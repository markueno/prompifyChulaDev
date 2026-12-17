import type { WebContainer } from '@webcontainer/api';
import { path as nodePath } from '~/utils/path';
import { atom, map, type MapStore } from 'nanostores';
import type { ActionAlert, BoltAction, FileHistory } from '~/types/actions';
import { createScopedLogger } from '~/utils/logger';
import { unreachable } from '~/utils/unreachable';
import type { ActionCallbackData } from './message-parser';
import type { BoltShell } from '~/utils/shell';
import type { PreviewsStore } from '~/lib/stores/previews';
import { chatId } from '~/lib/persistence';
import { bumpDataProxyVersion } from '~/lib/stores/data-version';
import { trace, traceStart } from '~/lib/diagnostics/clientTrace';
import { isDevServerCommand, shouldSkipShellCommand } from './shell-commands';
import { migrateKitPackages } from './kit-packages';

const logger = createScopedLogger('ActionRunner');

export type ActionStatus = 'pending' | 'running' | 'complete' | 'aborted' | 'failed';

export type BaseActionState = BoltAction & {
  status: Exclude<ActionStatus, 'failed'>;
  abort: () => void;
  executed: boolean;
  abortSignal: AbortSignal;
};

export type FailedActionState = BoltAction &
  Omit<BaseActionState, 'status'> & {
    status: Extract<ActionStatus, 'failed'>;
    error: string;
  };

export type ActionState = BaseActionState | FailedActionState;

type BaseActionUpdate = Partial<Pick<BaseActionState, 'status' | 'abort' | 'executed'>>;

export type ActionStateUpdate =
  | BaseActionUpdate
  | (Omit<BaseActionUpdate, 'status'> & { status: 'failed'; error: string });

type ActionsMap = MapStore<Record<string, ActionState>>;

class ActionCommandError extends Error {
  readonly _output: string;
  readonly _header: string;

  constructor(message: string, output: string) {
    // Create a formatted message that includes both the error message and output
    const formattedMessage = `Failed To Execute Shell Command: ${message}\n\nOutput:\n${output}`;
    super(formattedMessage);

    // Set the output separately so it can be accessed programmatically
    this._header = message;
    this._output = output;

    // Maintain proper prototype chain
    Object.setPrototypeOf(this, ActionCommandError.prototype);

    // Set the name of the error for better debugging
    this.name = 'ActionCommandError';
  }

  // Optional: Add a method to get just the terminal output
  get output() {
    return this._output;
  }
  get header() {
    return this._header;
  }
}

export class ActionRunner {
  #webcontainer: Promise<WebContainer>;
  #currentExecutionPromise: Promise<void> = Promise.resolve();
  #shellTerminal: () => BoltShell;
  #previewsStore?: PreviewsStore;
  #hadStartAction = false;
  #hadProductiveAction = false;
  runnerId = atom<string>(`${Date.now()}`);
  actions: ActionsMap = map({});
  onAlert?: (alert: ActionAlert) => void;
  buildOutput?: { path: string; exitCode: number; output: string };

  /*
   * Output of the most recent FAILED build. runAction() swallows action errors, so without this the
   * deploy flow could only report a stale or missing build folder ("Build directory not found")
   * instead of the real compiler error.
   */
  buildError?: { header: string; output: string };

  constructor(
    webcontainerPromise: Promise<WebContainer>,
    getShellTerminal: () => BoltShell,
    onAlert?: (alert: ActionAlert) => void,
    previewsStore?: PreviewsStore
  ) {
    this.#webcontainer = webcontainerPromise;
    this.#shellTerminal = getShellTerminal;
    this.onAlert = onAlert;
    this.#previewsStore = previewsStore;
  }

  addAction(data: ActionCallbackData) {
    const { actionId } = data;

    const actions = this.actions.get();
    const action = actions[actionId];

    if (action) {
      // action already added
      return;
    }

    const abortController = new AbortController();

    this.actions.setKey(actionId, {
      ...data.action,
      status: 'pending',
      executed: false,
      abort: () => {
        abortController.abort();
        this.#updateAction(actionId, { status: 'aborted' });
      },
      abortSignal: abortController.signal,
    });

    this.#currentExecutionPromise.then(() => {
      this.#updateAction(actionId, { status: 'running' });
    });
  }

  async runAction(data: ActionCallbackData, isStreaming: boolean = false) {
    const { actionId } = data;
    const action = this.actions.get()[actionId];

    if (!action) {
      unreachable(`Action ${actionId} not found`);
    }

    if (action.executed) {
      return; // No return value here
    }

    if (isStreaming && action.type !== 'file') {
      return; // No return value here
    }

    this.#updateAction(actionId, { ...action, ...data.action, executed: !isStreaming });

    this.#currentExecutionPromise = this.#currentExecutionPromise
      .then(() => {
        return this.#executeAction(actionId, isStreaming);
      })
      .catch(error => {
        console.error('Action failed:', error);
      });

    await this.#currentExecutionPromise;

    return;
  }

  async #executeAction(actionId: string, isStreaming: boolean = false) {
    const action = this.actions.get()[actionId];

    this.#updateAction(actionId, { status: 'running' });

    // File writes are too many to be useful on the timeline; everything else is one line each.
    const actionDone =
      action.type === 'file'
        ? undefined
        : traceStart(
            `action-${action.type}`,
            action.type === 'shell' || action.type === 'start' ? action.content.trim().slice(0, 80) : undefined
          );

    try {
      switch (action.type) {
        case 'shell': {
          /*
           * The AI cannot see what a command prints, so build / type-check runs and look-around
           * commands (grep, ls, cat, curl…) achieve nothing. They are not harmless either: every
           * shell action first stops whatever runs in the terminal, which is the dev server, so the
           * preview went down for nothing. Prompify runs its own build check after each reply
           * (build-check.ts) and reports real errors back to the AI.
           */
          if (shouldSkipShellCommand(action.content)) {
            logger.debug(`[shell] skipped (output is never seen, or the command is malformed): ${action.content}`);
            break;
          }

          this.#hadProductiveAction = true;
          await this.#runShellAction(action);
          break;
        }
        case 'file': {
          this.#hadProductiveAction = true;
          await this.#runFileAction(action);
          break;
        }
        case 'build': {
          this.#hadProductiveAction = true;

          // Never let a later failure fall back to an earlier build's output.
          this.buildOutput = undefined;
          this.buildError = undefined;

          const buildOutput = await this.#runBuildAction(action);

          // Store build output for deployment
          this.buildOutput = buildOutput;
          break;
        }
        case 'start': {
          this.#hadStartAction = true;
          this.#hadProductiveAction = true;

          // making the start app non blocking

          this.#runStartAction(action)
            .then(() => {
              actionDone?.('complete');
              this.#updateAction(actionId, { status: 'complete' });
            })
            .catch((err: Error) => {
              actionDone?.(action.abortSignal.aborted ? 'aborted' : `failed: ${err?.message ?? err}`);

              if (action.abortSignal.aborted) {
                return;
              }

              this.#updateAction(actionId, { status: 'failed', error: 'Action failed' });
              logger.error(`[${action.type}]:Action failed\n\n`, err);

              if (!(err instanceof ActionCommandError)) {
                return;
              }

              this.onAlert?.({
                type: 'error',
                title: 'Dev Server Failed',
                description: err.header,
                content: err.output,
              });
            });

          /*
           * adding a delay to avoid any race condition between 2 start actions
           * i am up for a better approach
           */
          await new Promise(resolve => setTimeout(resolve, 2000));

          return;
        }
        case 'data': {
          this.#hadProductiveAction = true;
          await this.#runDataAction(action);
          break;
        }
      }

      actionDone?.(action.abortSignal.aborted ? 'aborted' : 'complete');
      this.#updateAction(actionId, {
        status: isStreaming ? 'running' : action.abortSignal.aborted ? 'aborted' : 'complete',
      });
    } catch (error) {
      actionDone?.(
        action.abortSignal.aborted ? 'aborted' : `failed: ${error instanceof Error ? error.message : String(error)}`
      );

      if (action.abortSignal.aborted) {
        return;
      }

      this.#updateAction(actionId, { status: 'failed', error: 'Action failed' });
      logger.error(`[${action.type}]:Action failed\n\n`, error);

      if (action.type === 'build') {
        this.buildError =
          error instanceof ActionCommandError
            ? { header: error.header, output: error.output }
            : { header: 'Build Failed', output: error instanceof Error ? error.message : String(error) };
      }

      if (!(error instanceof ActionCommandError)) {
        return;
      }

      this.onAlert?.({
        type: 'error',
        title: action.type === 'build' ? 'Build Failed' : 'Dev Server Failed',
        description: error.header,
        content: error.output,
      });

      // re-throw the error to be caught in the promise chain
      throw error;
    }
  }

  /*
   * Data action — provisions Postgres tables + seeds sample rows via the
   * Prompify data proxy. Runs from the Prompify browser tab (session cookie
   * auth), NOT from the WebContainer. The AI emits a JSON body with tables[]
   * (each: tableName, columns[], sampleRows[]). For each table:
   *   1. POST /api/data/:chatId/schema  — creates the table (idempotent).
   *   2. POST /api/data/:chatId/:table/seed — bulk-inserts sample rows.
   *
   * Must run BEFORE type="start" so tables exist when the dev server boots.
   * Idempotent: schema POST uses ON CONFLICT DO NOTHING; seed is a no-op if
   * the table already has rows (the AI checks row_count in the ## App Database
   * section on subsequent turns).
   */
  async #runDataAction(action: ActionState) {
    if (action.type !== 'data') {
      unreachable('Expected data action');
    }

    const id = chatId.get();

    /*
     * Deployment plan step 1.4: every way table setup can fail used to end in a console line only,
     * so neither the user nor the AI saw it, and the AI's summary ("created the activities table")
     * stood unchallenged. Failures are now collected and raised as one chat alert at the end, with
     * the table name and the server's reason, which the existing "Ask Prompify" fix flow can use.
     */
    const failures: Array<{ table: string; reason: string }> = [];
    let requestedCount = 0;

    const reportFailures = () => {
      if (failures.length === 0) {
        return;
      }

      const names = [...new Set(failures.map(f => f.table))];
      const summary =
        requestedCount > 0
          ? `${names.length} of ${requestedCount} table${requestedCount === 1 ? '' : 's'} not set up: ${names.join(', ')}`
          : `Table setup did not run: ${failures[0].reason}`;

      this.onAlert?.({
        type: 'error',
        title: 'Table setup failed',
        description: summary,
        content: [
          'These tables were NOT created or seeded, even if a message says otherwise:',
          ...failures.map(f => `- ${f.table}: ${f.reason}`),
        ].join('\n'),
        source: 'terminal',
      });
    };

    if (!id) {
      logger.warn('data action: chatId not set — skipping table provisioning');
      failures.push({ table: '(all)', reason: 'no project id yet — open or save the project, then retry' });
      reportFailures();

      return;
    }

    let payload: {
      tables?: Array<{
        tableName: string;
        columns?: unknown[];
        sampleRows?: Record<string, unknown>[];
        category?: string;
      }>;
    };

    try {
      payload = JSON.parse(action.content);
    } catch {
      logger.error('data action: invalid JSON body');
      failures.push({ table: '(all)', reason: 'the data action was not valid JSON' });
      reportFailures();

      return;
    }

    const tables = Array.isArray(payload.tables) ? payload.tables : [];
    requestedCount = tables.length;

    if (tables.length === 0) {
      logger.warn('data action: no tables in payload');
      failures.push({ table: '(all)', reason: 'the data action listed no tables' });
      reportFailures();

      return;
    }

    for (const table of tables) {
      if (!table.tableName || !Array.isArray(table.columns) || table.columns.length === 0) {
        logger.warn(`data action: skipping invalid table definition for "${table.tableName}"`);
        failures.push({
          table: table.tableName || '(unnamed)',
          reason: !table.tableName ? 'table has no name' : 'table definition has no columns',
        });

        continue;
      }

      /*
       * 1. Create the table (idempotent — ON CONFLICT DO NOTHING on the
       *    registry). The schema endpoint takes { tableName, columns: [{name,
       *    type, nullable, defaultValue?}] }.
       */
      let skipSeed = false;

      try {
        const schemaRes = await fetch(`/api/data/${encodeURIComponent(id)}/schema`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tableName: table.tableName, columns: table.columns, category: table.category }),
        });

        if (!schemaRes.ok) {
          const err = await schemaRes.text();
          logger.warn(`data action: schema creation for "${table.tableName}" failed (${schemaRes.status}): ${err}`);
          failures.push({
            table: table.tableName,
            reason: `create failed (HTTP ${schemaRes.status}): ${err.slice(0, 300)}`,
          });

          continue;
        }

        /*
         * A master table already present in this workspace is linked rather than recreated. Skip
         * seeding only when it already carries rows — those belong to other projects and a second
         * set of samples would pile on top of them. A linked-but-empty table still needs seeding.
         */
        const result = (await schemaRes.json()) as { reused?: boolean; hasRows?: boolean };
        skipSeed = Boolean(result?.reused && result?.hasRows);

        logger.info(
          result?.reused
            ? `data action: reused existing table "${table.tableName}"${skipSeed ? ' (already populated)' : ''}`
            : `data action: created table "${table.tableName}"`
        );
      } catch (err) {
        logger.error(`data action: schema fetch failed for "${table.tableName}":`, err);
        failures.push({
          table: table.tableName,
          reason: `create request failed: ${err instanceof Error ? err.message : String(err)}`,
        });

        continue;
      }

      if (skipSeed) {
        continue;
      }

      /*
       * 2. Seed sample rows (if any). The seed endpoint accepts {rows: [...]}
       *    and bulk-inserts in one transaction.
       */
      const sampleRows = Array.isArray(table.sampleRows) ? table.sampleRows : [];

      if (sampleRows.length === 0) {
        continue;
      }

      try {
        const seedRes = await fetch(`/api/data/${encodeURIComponent(id)}/${encodeURIComponent(table.tableName)}/seed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rows: sampleRows }),
        });

        if (!seedRes.ok) {
          const err = await seedRes.text();
          logger.warn(`data action: seed for "${table.tableName}" failed (${seedRes.status}): ${err}`);
          failures.push({
            table: table.tableName,
            reason: `table created but sample rows not inserted (HTTP ${seedRes.status}): ${err.slice(0, 300)}`,
          });

          continue;
        }

        const result = (await seedRes.json()) as { inserted?: number; skipped?: boolean; reason?: string };

        // Skipping is the server refusing to seed a table that already has rows, not a failure.
        logger.info(
          result.skipped
            ? `data action: left "${table.tableName}" alone (${result.reason ?? 'already seeded'})`
            : `data action: seeded ${result.inserted ?? 0} rows into "${table.tableName}"`
        );
      } catch (err) {
        logger.error(`data action: seed fetch failed for "${table.tableName}":`, err);
        failures.push({
          table: table.tableName,
          reason: `table created but seeding request failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    reportFailures();

    /*
     * Signal the Data panel to re-list tables. The panel lists once on mount /
     * chatId-change; without this nudge it stays empty when the AI seeds tables
     * while the tab is open (the tables register under the same chatId, so that
     * dep doesn't change). The panel's refresh only updates the table list, not
     * the user's current view/step, so it's non-disruptive.
     */
    bumpDataProxyVersion();
  }

  async #runShellAction(action: ActionState) {
    if (action.type !== 'shell') {
      unreachable('Expected shell action');
    }

    const shell = this.#shellTerminal();
    await shell.ready();

    if (!shell || !shell.terminal || !shell.process) {
      unreachable('Shell terminal not found');
    }

    if (/\b(npm|pnpm|yarn|npx)\b/.test(action.content)) {
      await this.#migrateKitPackages();
    }

    const resp = await shell.executeCommand(
      this.runnerId.get(),
      action.content,
      () => {
        logger.debug(`[${action.type}]:Aborting Action\n\n`, action);
        action.abort();
      },
      { longRunning: isDevServerCommand(action.content) }
    );
    logger.debug(`${action.type} Shell Response: [exit code:${resp?.exitCode}]`);

    if (resp?.exitCode != 0) {
      throw new ActionCommandError(`Failed To Execute Shell Command`, resp?.output || 'No Output Available');
    }
  }

  async #runStartAction(action: ActionState) {
    if (action.type !== 'start') {
      unreachable('Expected shell action');
    }

    if (!this.#shellTerminal) {
      unreachable('Shell terminal not found');
    }

    const shell = this.#shellTerminal();
    await shell.ready();

    if (!shell || !shell.terminal || !shell.process) {
      unreachable('Shell terminal not found');
    }

    const installResp = await this.#installDependenciesIfMissing(shell);

    if (installResp && installResp.exitCode !== 0) {
      throw new ActionCommandError(
        'Dependency installation failed (auto-install before start)',
        installResp.output || 'No output available'
      );
    }

    const resp = await shell.executeCommand(
      this.runnerId.get(),
      action.content,
      () => {
        logger.debug(`[${action.type}]:Aborting Action\n\n`, action);
        action.abort();
      },
      { longRunning: true }
    );
    logger.debug(`${action.type} Shell Response: [exit code:${resp?.exitCode}]`);

    /*
     * 130 = stopped with Ctrl+C. A dev server only ends that way when something stopped it on
     * purpose — the next command (executeCommand always interrupts first), a restart, or the user
     * in the terminal. Reporting it as "Failed To Start Application" sent the auto-fix to the AI
     * with a log that showed `VITE ready` followed by ^C, and the AI rewrote working files looking
     * for a bug that was not there (seen after a dev server had run fine for an hour).
     */
    if (resp?.exitCode === 130) {
      logger.debug('[start] dev server was stopped (Ctrl+C), not a start failure');

      // Prompify's own interruptions call the abort callback above; an outside kill does not.
      if (!action.abortSignal.aborted) {
        this.#restartDevServerIfDied(action.content);
      }

      return resp;
    }

    if (resp?.exitCode != 0) {
      throw new ActionCommandError('Failed To Start Application', resp?.output || 'No Output Available');
    }

    return resp;
  }

  async #runFileAction(action: ActionState) {
    if (action.type !== 'file') {
      unreachable('Expected file action');
    }

    const webcontainer = await this.#webcontainer;
    const relativePath = nodePath.relative(webcontainer.workdir, action.filePath);

    let folder = nodePath.dirname(relativePath);

    // remove trailing slashes
    folder = folder.replace(/\/+$/g, '');

    if (folder !== '.') {
      try {
        await webcontainer.fs.mkdir(folder, { recursive: true });
        logger.debug('Created folder', folder);
      } catch (error) {
        logger.error('Failed to create folder\n\n', error);
      }
    }

    try {
      await webcontainer.fs.writeFile(relativePath, action.content);
      logger.debug(`File written ${relativePath}`);
    } catch (error) {
      logger.error('Failed to write file\n\n', error);
    }
  }

  #updateAction(id: string, newState: ActionStateUpdate) {
    const actions = this.actions.get();

    this.actions.setKey(id, { ...actions[id], ...newState });
  }

  async getFileHistory(filePath: string): Promise<FileHistory | null> {
    try {
      const webcontainer = await this.#webcontainer;
      const historyPath = this.#getHistoryPath(filePath);
      const content = await webcontainer.fs.readFile(historyPath, 'utf-8');

      return JSON.parse(content);
    } catch (error) {
      logger.error('Failed to get file history:', error);
      return null;
    }
  }

  async saveFileHistory(filePath: string, history: FileHistory) {
    // const webcontainer = await this.#webcontainer;
    const historyPath = this.#getHistoryPath(filePath);

    await this.#runFileAction({
      type: 'file',
      filePath: historyPath,
      content: JSON.stringify(history),
      changeSource: 'auto-save',
    } as any);
  }

  #getHistoryPath(filePath: string) {
    return nodePath.join('.history', filePath);
  }

  async #runBuildAction(action: ActionState) {
    if (action.type !== 'build') {
      unreachable('Expected build action');
    }

    const webcontainer = await this.#webcontainer;

    console.log('[ActionRunner] Starting build process...');
    console.log('[ActionRunner] WebContainer workdir:', webcontainer.workdir);

    // Create a new terminal specifically for the build
    const buildProcess = await webcontainer.spawn('npm', ['run', 'build']);

    let output = '';
    buildProcess.output.pipeTo(
      new WritableStream({
        write(data) {
          output += data;
        },
      })
    );

    const exitCode = await buildProcess.exit;

    if (exitCode !== 0) {
      console.error('[ActionRunner] Build failed with exit code:', exitCode);
      console.error('[ActionRunner] Build output:', output);
      throw new ActionCommandError('Build Failed', output || 'No Output Available');
    }

    console.log('[ActionRunner] Build completed successfully');
    console.log('[ActionRunner] Build output:', output);

    // Get the build output directory path
    const buildDir = nodePath.join(webcontainer.workdir, 'dist');

    console.log('[ActionRunner] Expected build directory:', buildDir);
    console.log('[ActionRunner] WebContainer workdir type:', typeof webcontainer.workdir);
    console.log('[ActionRunner] WebContainer workdir length:', webcontainer.workdir.length);
    console.log('[ActionRunner] Is workdir absolute?', nodePath.isAbsolute(webcontainer.workdir));
    console.log('[ActionRunner] Workdir starts with /home?', webcontainer.workdir.startsWith('/home'));

    // Try to list the root directory to see what's available
    try {
      const rootContents = await webcontainer.fs.readdir('/', { withFileTypes: true });
      console.log(
        '[ActionRunner] Root directory contents:',
        rootContents.map(entry => entry.name)
      );
    } catch (error) {
      console.log('[ActionRunner] Cannot access root directory:', error);
    }

    // Try to list the workdir to see what's available
    try {
      const workdirContents = await webcontainer.fs.readdir('.', { withFileTypes: true });
      console.log(
        '[ActionRunner] Workdir contents (using .):',
        workdirContents.map(entry => entry.name)
      );
    } catch (error) {
      console.log('[ActionRunner] Cannot access workdir using .:', error);
    }

    /*
     * The key insight: webcontainer.fs methods expect RELATIVE paths, not absolute paths
     * So we need to use 'dist' instead of '/home/project-m9jw7fwv2t/dist'
     */
    const relativeBuildDir = 'dist';
    console.log('[ActionRunner] Using relative build directory:', relativeBuildDir);

    // Try to access the dist directory using relative path
    try {
      const buildDirContents = await webcontainer.fs.readdir(relativeBuildDir, { withFileTypes: true });
      console.log(
        '[ActionRunner] Build directory contents (using relative path):',
        buildDirContents.map(entry => entry.name)
      );

      // Success! Return the full path for the caller
      return {
        path: buildDir, // Return the full path for external use
        exitCode,
        output,
      };
    } catch (error) {
      console.log('[ActionRunner] Cannot access dist using relative path:', error);
    }

    // If the expected dist directory doesn't exist, try alternative build directories
    console.log('[ActionRunner] Expected build directory not accessible, trying alternatives...');

    const possibleBuildDirs = ['build', 'dist', 'out', '.output'];

    for (const dir of possibleBuildDirs) {
      try {
        console.log(`[ActionRunner] Trying alternative directory: ${dir}`);

        const altContents = await webcontainer.fs.readdir(dir, { withFileTypes: true });
        console.log(`[ActionRunner] Found alternative build directory: ${dir}`);
        console.log(
          `[ActionRunner] Contents:`,
          altContents.map(entry => entry.name)
        );

        // Use the first alternative directory that exists and has content
        if (altContents.length > 0) {
          const altBuildDir = nodePath.join(webcontainer.workdir, dir);
          console.log(`[ActionRunner] Using alternative build directory: ${altBuildDir}`);

          return {
            path: altBuildDir,
            exitCode,
            output,
          };
        }
      } catch (altError) {
        console.log(`[ActionRunner] Cannot access ${dir}:`, altError);
        // Continue checking other directories
      }
    }

    // If no alternative directories found, throw error
    throw new ActionCommandError(
      'Build Failed - No build output directory found',
      `Expected build directory ${buildDir} not found. Build output: ${output}`
    );
  }

  /*
   * Safety net: if node_modules is missing, install before starting. This catches cases where
   * the AI forgot to include an `npm install` shell action. Uses `npm ci` when a lock file
   * exists (faster, uses the lock file directly). Returns undefined when nothing needed
   * installing, otherwise the install command's result for the caller to judge.
   */
  /*
   * Apps made before 2026-12-17 install the CRM / Inventory kit from GitHub, which fails inside the
   * preview (see kit-packages.ts). Point them at the npm copy before npm runs. Best-effort: on any
   * error npm simply runs as before.
   */
  async #migrateKitPackages() {
    try {
      const webcontainer = await this.#webcontainer;
      let packageJson: string;

      try {
        packageJson = await webcontainer.fs.readFile('package.json', 'utf-8');
      } catch {
        return;
      }

      let packageLock: string | undefined;

      try {
        packageLock = await webcontainer.fs.readFile('package-lock.json', 'utf-8');
      } catch {
        packageLock = undefined;
      }

      const migration = migrateKitPackages(packageJson, packageLock);

      if (migration.migrated.length === 0) {
        return;
      }

      if (migration.packageJson !== undefined) {
        await webcontainer.fs.writeFile('package.json', migration.packageJson);
      }

      if (migration.packageLock === null) {
        await webcontainer.fs.rm('package-lock.json', { force: true });
      } else if (migration.packageLock !== undefined) {
        await webcontainer.fs.writeFile('package-lock.json', migration.packageLock);
      }

      trace('kit-migrated', migration.migrated.join(', '));
    } catch (error) {
      logger.warn('Could not point the kit dependencies at npm', error);
    }
  }

  async #installDependenciesIfMissing(shell: BoltShell) {
    await this.#migrateKitPackages();

    const webcontainer = await this.#webcontainer;

    try {
      await webcontainer.fs.readdir('node_modules');
      return undefined;
    } catch {
      // node_modules is missing — install below
    }

    let hasLockFile = false;

    try {
      await webcontainer.fs.readFile('package-lock.json');
      hasLockFile = true;
    } catch {
      try {
        await webcontainer.fs.readFile('pnpm-lock.yaml');
        hasLockFile = true;
      } catch {
        // no lock file — fall back to npm install
      }
    }

    const installCmd = hasLockFile ? 'npm ci' : 'npm install';

    logger.debug(`[start] node_modules missing — auto-running ${installCmd}`);

    return shell.executeCommand(this.runnerId.get(), installCmd, () => {
      logger.debug('[start] Aborting auto-install');
    });
  }

  async maybeAutoStartDevServer() {
    /*
     * The artifact closes when its text finishes streaming, which is usually BEFORE its queued
     * actions have run. Starting the dev server at that moment did two things wrong: it ran ahead
     * of a start action that simply had not been reached yet (#hadStartAction is only set when
     * the action executes), and executeCommand sends Ctrl+C first, so it interrupted whatever
     * was running — typically `npm install` — and then failed with exit 127 because vite was not
     * installed. Wait for the queue to drain, then decide.
     */
    let queue: Promise<void>;
    const queueDrained = traceStart('autostart-wait-queue');

    do {
      queue = this.#currentExecutionPromise;
      await queue.catch(() => undefined);
    } while (queue !== this.#currentExecutionPromise);

    queueDrained();

    if (this.#hadStartAction || !this.#hadProductiveAction || !this.#previewsStore) {
      return;
    }

    const runningPreviews = this.#previewsStore.previews.get();

    if (runningPreviews.length > 0) {
      return;
    }

    try {
      logger.info('Auto-injecting npm run dev (preview down, no start action in artifact)');
      trace('autostart-dev-server');

      const shell = this.#shellTerminal();
      await shell.ready();

      if (!shell || !shell.terminal || !shell.process) {
        return;
      }

      const installResp = await this.#installDependenciesIfMissing(shell);

      if (installResp && installResp.exitCode !== 0) {
        logger.warn(`[auto-start] dependency install exited with code ${installResp.exitCode}; not starting`);
        return;
      }

      let interrupted = false;
      const resp = await shell.executeCommand(
        this.runnerId.get(),
        'npm run dev',
        () => {
          interrupted = true;
          logger.debug('[auto-start] Aborted');
        },
        { longRunning: true }
      );

      if (resp?.exitCode === 130 && !interrupted) {
        this.#restartDevServerIfDied('npm run dev');
      } else if (resp?.exitCode !== 0) {
        logger.warn(`[auto-start] npm run dev exited with code ${resp?.exitCode}`);
      }
    } catch (error) {
      logger.warn('Auto-start dev server failed:', error);
    }
  }

  /*
   * Reopening a project whose files came from its saved snapshot (see WorkbenchStore._runAction):
   * the chat's old shell / start / data steps are skipped, so start the app once here: point old
   * kit dependencies at npm, install when node_modules is missing, then run the project's latest
   * start command. Returns the failure for the caller to show (this runner's own alerts would be
   * filtered out as belonging to an old message).
   */
  async startAppAfterRestore(command: string): Promise<ActionAlert | undefined> {
    const webcontainer = await this.#webcontainer;

    try {
      await webcontainer.fs.readFile('package.json', 'utf-8');
    } catch {
      trace('restore-start', 'no package.json: nothing to start');
      return undefined;
    }

    const shell = this.#shellTerminal();
    await shell.ready();

    if (!shell || !shell.terminal || !shell.process) {
      return undefined;
    }

    trace('restore-start', command.slice(0, 80));

    const installResp = await this.#installDependenciesIfMissing(shell);

    if (installResp && installResp.exitCode !== 0) {
      return {
        type: 'error',
        title: 'Dev Server Failed',
        description: 'Dependency installation failed (auto-install before start)',
        content: installResp.output || 'No output available',
      };
    }

    await this.#runDevServer(command);

    return undefined;
  }

  /** When the dev server was restarted after dying on its own, for the rate limit below. */
  #devServerRestarts: number[] = [];

  /*
   * Browsers put a background tab to sleep (Edge "sleeping tabs", Chrome tab freezing). When the
   * tab wakes up, the dev server inside the WebContainer has been killed (exit 130, `^C` in the
   * log) and nothing started it again: the preview stayed blank / white until the user asked the
   * AI, whose diagnostic shell commands then interrupted every restart. Seen on 2026-11-30 a few
   * seconds after the tab became visible again, both times after ~15 minutes in the background.
   *
   * Only called when Prompify did not stop the server itself (every executeCommand calls the
   * running command's abort callback before sending Ctrl+C). At most 3 restarts per 10 minutes so
   * a server that keeps dying is not restarted forever.
   */
  #restartDevServerIfDied(command: string) {
    const now = Date.now();
    this.#devServerRestarts = this.#devServerRestarts.filter(t => now - t < 10 * 60_000);

    if (this.#devServerRestarts.length >= 3) {
      logger.warn('[dev-server] died again — not restarting (3 restarts in 10 minutes)');
      trace('dev-server-restart', 'limit reached');

      return;
    }

    this.#devServerRestarts.push(now);
    trace('dev-server-restart', command.trim().slice(0, 80));
    setTimeout(
      () => void this.#runDevServer(command).catch(err => logger.warn('dev server restart failed', err)),
      1000
    );
  }

  async #runDevServer(command: string) {
    const shell = this.#shellTerminal();
    await shell.ready();

    if (!shell || !shell.terminal || !shell.process) {
      return;
    }

    // Something else started in the meantime (a new command, the next start action): leave it alone.
    if (shell.executionState.get()?.active || (this.#previewsStore?.previews.get().length ?? 0) > 0) {
      return;
    }

    let interrupted = false;
    const resp = await shell.executeCommand(
      this.runnerId.get(),
      command,
      () => {
        interrupted = true;
      },
      { longRunning: true }
    );

    if (resp?.exitCode === 130 && !interrupted) {
      this.#restartDevServerIfDied(command);
    }
  }
}
