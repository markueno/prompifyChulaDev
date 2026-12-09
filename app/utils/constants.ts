import type { Template } from '~/types/template';

// Generate a unique workdir name for each browser session
const generateUniqueWorkdirName = () => {
  // Use sessionStorage to maintain the same ID within a browser session
  if (typeof window !== 'undefined' && window.sessionStorage) {
    let sessionId = window.sessionStorage.getItem('bolt-session-id');

    if (!sessionId) {
      sessionId = Math.random().toString(36).substring(2, 15);
      window.sessionStorage.setItem('bolt-session-id', sessionId);
    }

    return `project-${sessionId}`;
  }

  // Fallback for SSR or when sessionStorage is not available
  return `project-${Math.random().toString(36).substring(2, 15)}`;
};

export const WORK_DIR_NAME = generateUniqueWorkdirName();
export const WORK_DIR = `/home/${WORK_DIR_NAME}`;
export const MODIFICATIONS_TAG_NAME = 'bolt_file_modifications';
export const MODEL_REGEX = /^\[Model: (.*?)\]\n\n/;
export const PROVIDER_REGEX = /\[Provider: (.*?)\]\n\n/;
/*
 * Default model for generation. Defined by the Deepseek provider (providers/deepseek.ts).
 * Flash since 2026-12-01: Pro took 20+ minutes per generation (about 6–7 tokens/s), long enough for
 * the browser to put the builder tab to sleep mid-generation.
 */
export const DEFAULT_MODEL = 'deepseek-v4-flash';

/*
 * Models no longer offered, and what to use instead. Old chats name the model in every user message
 * and browsers keep the last choice in a cookie, so both are mapped here rather than failing.
 * V4 Pro removed 2026-12-09: too slow for app generation, and only admins could switch away from it.
 */
export const RETIRED_MODELS: Record<string, string> = { 'deepseek-v4-pro': DEFAULT_MODEL };

export const currentModelName = (model: string) => RETIRED_MODELS[model] ?? model;
export const PROMPT_COOKIE_KEY = 'cachedPrompt';
export const DISABLE_DYNAMIC_MODELS = 'DISABLE_DYNAMIC_MODELS';

// Environment variable utilities for individual button controls
export const isImportChatHidden = (): boolean => {
  const hideButton = import.meta.env.VITE_HIDE_IMPORT_CHAT;
  return hideButton === 'true' || hideButton === '1';
};

export const isImportFolderHidden = (): boolean => {
  const hideButton = import.meta.env.VITE_HIDE_IMPORT_FOLDER;
  return hideButton === 'true' || hideButton === '1';
};

export const isGitCloneHidden = (): boolean => {
  const hideButton = import.meta.env.VITE_HIDE_GIT_CLONE;
  return hideButton === 'true' || hideButton === '1';
};

// Legacy function for backward compatibility
export const isImportButtonsHidden = (): boolean => {
  // Check for the VITE_HIDE_IMPORT_BUTTONS environment variable
  const hideButtons = import.meta.env.VITE_HIDE_IMPORT_BUTTONS;
  return hideButtons === 'true' || hideButtons === '1';
};

// Environment variable utility for hiding settings
export const isSettingsHidden = (): boolean => {
  const hideSettings = import.meta.env.VITE_HIDE_SETTINGS;
  return hideSettings === 'true' || hideSettings === '1';
};

/*
 * PROVIDER_LIST, DEFAULT_PROVIDER and providerBaseUrlEnvKeys used to live here. They instantiated
 * LLMManager at module scope, which pulled all nineteen providers and their @ai-sdk packages into
 * the client bundle — ~600 KB gzipped — because this file is imported by a dozen client modules.
 * They now live in ./constants.server.ts. The browser gets provider metadata from /api/models.
 *
 * Everything remaining in this file must stay free of ~/lib/modules/llm imports.
 */

// starter Templates

export const STARTER_TEMPLATES: Template[] = [
  {
    name: 'bolt-astro-basic',
    label: 'Astro Basic',
    description: 'Lightweight Astro starter template for building fast static websites',
    githubRepo: 'thecodacus/bolt-astro-basic-template',
    tags: ['astro', 'blog', 'performance'],
    icon: 'i-bolt:astro',
  },
  {
    name: 'bolt-nextjs-shadcn',
    label: 'Next.js with shadcn/ui',
    description: 'Next.js starter fullstack template integrated with shadcn/ui components and styling system',
    githubRepo: 'thecodacus/bolt-nextjs-shadcn-template',
    tags: ['nextjs', 'react', 'typescript', 'shadcn', 'tailwind'],
    icon: 'i-bolt:nextjs',
  },
  {
    name: 'bolt-qwik-ts',
    label: 'Qwik TypeScript',
    description: 'Qwik framework starter with TypeScript for building resumable applications',
    githubRepo: 'thecodacus/bolt-qwik-ts-template',
    tags: ['qwik', 'typescript', 'performance', 'resumable'],
    icon: 'i-bolt:qwik',
  },
  {
    name: 'bolt-remix-ts',
    label: 'Remix TypeScript',
    description: 'Remix framework starter with TypeScript for full-stack web applications',
    githubRepo: 'thecodacus/bolt-remix-ts-template',
    tags: ['remix', 'typescript', 'fullstack', 'react'],
    icon: 'i-bolt:remix',
  },
  {
    name: 'bolt-slidev',
    label: 'Slidev Presentation',
    description: 'Slidev starter template for creating developer-friendly presentations using Markdown',
    githubRepo: 'thecodacus/bolt-slidev-template',
    tags: ['slidev', 'presentation', 'markdown'],
    icon: 'i-bolt:slidev',
  },
  {
    name: 'bolt-sveltekit',
    label: 'SvelteKit',
    description: 'SvelteKit starter template for building fast, efficient web applications',
    // Was 'bolt-sveltekit-template' (missing owner — guaranteed 404; same bug exists upstream).
    githubRepo: 'xKevIsDev/bolt-sveltekit-template',
    tags: ['svelte', 'sveltekit', 'typescript'],
    icon: 'i-bolt:svelte',
  },
  {
    name: 'vanilla-vite',
    label: 'Vanilla + Vite',
    description: 'Minimal Vite starter template for vanilla JavaScript projects',
    githubRepo: 'thecodacus/vanilla-vite-template',
    tags: ['vite', 'vanilla-js', 'minimal'],
    icon: 'i-bolt:vite',
  },
  {
    name: 'bolt-vite-react',
    label: 'React + Vite + typescript',
    description: 'React starter template powered by Vite for fast development experience',
    githubRepo: 'thecodacus/bolt-vite-react-ts-template',
    tags: ['react', 'vite', 'frontend'],
    icon: 'i-bolt:react',
  },
  {
    name: 'prompify-helpdesk',
    label: 'Helpdesk',
    description:
      'Support ticketing app: ticket queue, conversations, dashboard and custom ticket fields (Ticketfy design)',
    githubRepo: 'prompifysup-hub/ticketing',
    tags: ['react', 'vite', 'helpdesk', 'ticketing'],
    icon: 'i-bolt:react',
  },
  {
    name: 'prompify-appointments',
    label: 'Appointments',
    description:
      'Scheduling app: day / week / month / year / agenda calendar, drag and drop, staff, online booking page (Big Calendar design)',
    githubRepo: 'prompifysup-hub/appointments',
    tags: ['react', 'vite', 'appointments', 'booking', 'calendar'],
    icon: 'i-bolt:react',
  },
  {
    name: 'prompify-crm',
    label: 'CRM',
    description:
      'Sales CRM: leads overview with KPIs, contacts with notes and tasks, companies, drag-and-drop deal pipeline (Atomic CRM design)',
    githubRepo: 'prompifysup-hub/crm',
    tags: ['react', 'vite', 'crm', 'sales', 'leads'],
    icon: 'i-bolt:react',
  },
  {
    name: 'prompify-warehouse',
    label: 'Warehouse',
    description:
      'Warehouse / inventory app: items, locations, stock movements, purchase orders, suppliers (shadcn-admin-kit design)',
    githubRepo: 'prompifysup-hub/inventory',
    tags: ['react', 'vite', 'inventory', 'warehouse', 'stock'],
    icon: 'i-bolt:react',
  },
  {
    name: 'prompify-projects',
    label: 'Projects',
    description: 'Project management: board with drag and drop, issues, backlog, sprints, roadmap, team',
    githubRepo: 'prompifysup-hub/projects',
    tags: ['react', 'vite', 'projects', 'kanban'],
    icon: 'i-bolt:react',
  },
  {
    name: 'prompify-landing',
    label: 'Landing page',
    description: 'Marketing landing page: hero, features, testimonials, pricing, FAQ, contact form (Tailark design)',
    githubRepo: 'prompifysup-hub/landing',
    tags: ['react', 'vite', 'landing', 'marketing'],
    icon: 'i-bolt:react',
  },
  {
    name: 'bolt-vite-ts',
    label: 'Vite + TypeScript',
    description: 'Vite starter template with TypeScript configuration for type-safe development',
    githubRepo: 'thecodacus/bolt-vite-ts-template',
    tags: ['vite', 'typescript', 'minimal'],
    icon: 'i-bolt:typescript',
  },
  {
    name: 'bolt-vue',
    label: 'Vue.js',
    description: 'Vue.js starter template with modern tooling and best practices',
    githubRepo: 'thecodacus/bolt-vue-template',
    tags: ['vue', 'typescript', 'frontend'],
    icon: 'i-bolt:vue',
  },
  {
    name: 'bolt-angular',
    label: 'Angular Starter',
    description: 'A modern Angular starter template with TypeScript support and best practices configuration',
    githubRepo: 'thecodacus/bolt-angular-template',
    tags: ['angular', 'typescript', 'frontend', 'spa'],
    icon: 'i-bolt:angular',
  },
];
