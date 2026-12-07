import ignore from 'ignore';
import type { ProviderInfo } from '~/types/model';
import type { Template } from '~/types/template';
import { STARTER_TEMPLATES } from './constants';
import { applyWizardChoices, wizardGuides } from '~/lib/template-customize';
import { DESIGN_SYSTEMS } from '~/lib/design-systems';
import type { WizardChoices } from '~/lib/stores/vertical';

const starterTemplateSelectionPrompt = (templates: Template[]) => `
You are an experienced developer who helps people choose the best starter template for their projects.

Available templates:
<template>
  <name>blank</name>
  <description>Empty starter for simple scripts and trivial tasks that don't require a full template setup</description>
  <tags>basic, script</tags>
</template>
${templates
  .map(
    template => `
<template>
  <name>${template.name}</name>
  <description>${template.description}</description>
  ${template.tags ? `<tags>${template.tags.join(', ')}</tags>` : ''}
</template>
`
  )
  .join('\n')}

Response Format:
<selection>
  <templateName>{selected template name}</templateName>
  <title>{a proper title for the project}</title>
</selection>

Examples:

<example>
User: I need to build a todo app
Response:
<selection>
  <templateName>bolt-vite-react</templateName>
  <title>Simple React todo application</title>
</selection>
</example>

<example>
User: Write a script to generate numbers from 1 to 100
Response:
<selection>
  <templateName>blank</templateName>
  <title>script to generate numbers from 1 to 100</title>
</selection>
</example>

Instructions:
1. For trivial tasks and simple scripts, always recommend the blank template
2. For anything with a user interface (apps, dashboards, tools, sites), recommend bolt-vite-react unless the request clearly asks for plain JavaScript or TypeScript without React
3. Only the templates listed above exist; never invent a template name
4. Follow the exact XML format
5. Consider both technical requirements and tags
6. If no perfect match exists, recommend bolt-vite-react

Important: Provide only the selection tags in your response, no additional text.
MOST IMPORTANT: Choose the most reliable template based on requirements, not a hunch.
`;

/*
 * Templates a free-form prompt may start from. Published apps are hosted as static files (Netlify
 * today, Prompify hosting later), so the build must produce a plain index.html. Server-rendered
 * starters (Remix, Next.js, SvelteKit, Astro, Qwik) and non-app ones (Slidev, Angular) are left out:
 * a free-form "sales CRM" prompt once picked Remix, which then could not be deployed without a manual
 * SPA-mode conversion. Wizard-built prompts never get here; they use VERTICAL_TEMPLATES
 * (bolt-vite-react) in ~/lib/stores/vertical.
 */
export const DEFAULT_APP_TEMPLATE = 'bolt-vite-react';
export const DEPLOYABLE_TEMPLATE_NAMES = [DEFAULT_APP_TEMPLATE, 'bolt-vite-ts', 'vanilla-vite'];

const templates: Template[] = STARTER_TEMPLATES.filter(t => DEPLOYABLE_TEMPLATE_NAMES.includes(t.name));

/**
 * Keep the LLM's answer inside the allowlist: 'blank' stays blank, a listed template is used as is,
 * and anything else (an invented name, a template outside the list) becomes the default app template.
 */
export function coerceToDeployableTemplate(name: string): string {
  if (name === 'blank' || DEPLOYABLE_TEMPLATE_NAMES.includes(name)) {
    return name;
  }

  return DEFAULT_APP_TEMPLATE;
}

const parseSelectedTemplate = (llmOutput: string): { template: string; title: string } | null => {
  try {
    // Extract content between <templateName> tags
    const templateNameMatch = llmOutput.match(/<templateName>(.*?)<\/templateName>/);
    const titleMatch = llmOutput.match(/<title>(.*?)<\/title>/);

    if (!templateNameMatch) {
      return null;
    }

    return { template: templateNameMatch[1].trim(), title: titleMatch?.[1].trim() || 'Untitled Project' };
  } catch (error) {
    console.error('Error parsing template selection:', error);
    return null;
  }
};

export const selectStarterTemplate = async (options: { message: string; model: string; provider: ProviderInfo }) => {
  const { message, model, provider } = options;
  const requestBody = {
    message,
    model,
    provider,
    system: starterTemplateSelectionPrompt(templates),
  };
  const response = await fetch('/api/llmcall', {
    method: 'POST',
    body: JSON.stringify(requestBody),
  });
  const respJson: { text: string } = await response.json();
  console.log(respJson);

  const { text } = respJson;
  const selectedTemplate = parseSelectedTemplate(text);

  if (selectedTemplate) {
    const template = coerceToDeployableTemplate(selectedTemplate.template);

    if (template !== selectedTemplate.template) {
      console.log(`Template "${selectedTemplate.template}" is not deployable as a static site; using ${template}`);
    }

    return { ...selectedTemplate, template };
  } else {
    console.log(`No template selected, using ${DEFAULT_APP_TEMPLATE}`);

    return {
      template: DEFAULT_APP_TEMPLATE,
      title: '',
    };
  }
};

/*
 * Fetch template files through our own server route (mirrors upstream bolt.diy).
 *
 * The previous implementation walked the GitHub Contents API from the BROWSER — one request
 * per directory and per file (~40 per import), unauthenticated (60/hour IP limit), so a
 * couple of imports rate-limited the user for an hour and every template fell back to blank.
 * The server route downloads the repo as a single zip (codeload first, which is not governed
 * by the API rate limit) and returns the extracted file list.
 */
const getGitHubRepoContent = async (repoName: string): Promise<{ name: string; path: string; content: string }[]> => {
  try {
    const response = await fetch(`/api/github-template?repo=${encodeURIComponent(repoName)}`);

    if (!response.ok) {
      let details = '';

      try {
        const body = (await response.json()) as { error?: string; details?: string };
        details = body.error || body.details || '';
      } catch {
        // ignore unparseable body
      }

      throw new Error(`Failed to fetch template (status ${response.status})${details ? `: ${details}` : ''}`);
    }

    return (await response.json()) as { name: string; path: string; content: string }[];
  } catch (error) {
    console.error('Error fetching template contents:', error);
    throw error;
  }
};

export async function getTemplates(templateName: string, title?: string, choices?: WizardChoices | null) {
  const template = STARTER_TEMPLATES.find(t => t.name == templateName);

  if (!template) {
    return null;
  }

  const githubRepo = template.githubRepo;
  const files = await getGitHubRepoContent(githubRepo);

  let filteredFiles = files;

  /*
   * ignoring common unwanted files
   * exclude    .git
   */
  filteredFiles = filteredFiles.filter(x => x.path.startsWith('.git') == false);

  // exclude    lock files
  const comminLockFiles = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];
  filteredFiles = filteredFiles.filter(x => comminLockFiles.includes(x.name) == false);

  // exclude    .bolt
  filteredFiles = filteredFiles.filter(x => x.path.startsWith('.bolt') == false);

  // Apply the wizard's theme and audience to the template's own files (template-customize.ts).
  const customized = applyWizardChoices(filteredFiles, choices);
  filteredFiles = customized.files;

  // check for ignore file in .bolt folder
  const templateIgnoreFile = files.find(x => x.path.startsWith('.bolt') && x.name == 'ignore');

  const filesToImport = {
    files: filteredFiles,
    ignoreFile: [] as typeof filteredFiles,
  };

  if (templateIgnoreFile) {
    // redacting files specified in ignore file
    const ignorepatterns = templateIgnoreFile.content.split('\n').map(x => x.trim());
    const ig = ignore().add(ignorepatterns);

    // filteredFiles = filteredFiles.filter(x => !ig.ignores(x.path))
    const ignoredFiles = filteredFiles.filter(x => ig.ignores(x.path));

    filesToImport.files = filteredFiles;
    filesToImport.ignoreFile = ignoredFiles;
  }

  /*
   * The template's read-only list goes into the project as .bolt/ignore, so the builder can refuse
   * AI writes to those files (workbench.ts) and the server can name them on every message
   * (stream-text.ts) — the list below in the first user message is gone after the first reply.
   */
  const projectFiles = templateIgnoreFile
    ? [...filesToImport.files, { path: '.bolt/ignore', content: templateIgnoreFile.content }]
    : filesToImport.files;

  const assistantMessage = `
<boltArtifact id="imported-files" title="${title || 'Importing Starter Files'}" type="bundled">
${projectFiles
  .map(
    file =>
      `<boltAction type="file" filePath="${file.path}">
${file.content}
</boltAction>`
  )
  .join('\n')}
</boltArtifact>
`;
  let userMessage = ``;
  const templatePromptFile = files.filter(x => x.path.startsWith('.bolt')).find(x => x.name == 'prompt');

  if (templatePromptFile) {
    userMessage = `
TEMPLATE INSTRUCTIONS:
${templatePromptFile.content}

IMPORTANT: Dont Forget to install the dependencies before running the app
---
`;
  }

  // The template's wizard mapping files (.bolt/wizard), only the sections matching the answers.
  const guides = wizardGuides(files, choices, brand => DESIGN_SYSTEMS[brand]);

  if (guides) {
    userMessage += `
HOW TO APPLY THE USER'S DESCRIPTION AND CHOICES TO THIS TEMPLATE:
${guides}
---
`;
  }

  if (customized.applied.length > 0) {
    userMessage += `
ALREADY APPLIED BY PROMPIFY from the user's choices (keep these; do not undo or override them):
${customized.applied.map(line => `- ${line}`).join('\n')}
---
`;
  }

  if (filesToImport.ignoreFile.length > 0) {
    userMessage =
      userMessage +
      `
STRICT FILE ACCESS RULES - READ CAREFULLY:

The following files are READ-ONLY and must never be modified:
${filesToImport.ignoreFile.map(file => `- ${file.path}`).join('\n')}

Permitted actions:
✓ Import these files as dependencies
✓ Read from these files
✓ Reference these files

Strictly forbidden actions:
❌ Modify any content within these files
❌ Delete these files
❌ Rename these files
❌ Move these files
❌ Create new versions of these files
❌ Suggest changes to these files

Any attempt to modify these protected files will result in immediate termination of the operation.

If you need to make changes to functionality, create new files instead of modifying the protected ones listed above.
---
`;
  }

  userMessage += `
---
template import is done, and you can now use the imported files,
edit only the files that need to be changed, and you can create new files as needed.
DO NOT EDIT/WRITE ANY FILES THAT ALREADY EXIST IN THE PROJECT AND DO NOT NEED TO BE MODIFIED
---
PRIORITY: my original request comes first. Its description and choices (style, colours, who uses
the app) override the template's defaults; the template instructions above say how the project is
organised and how to apply them.
Now that the Template is imported please continue with my original request
`;

  return {
    assistantMessage,
    userMessage,
  };
}
