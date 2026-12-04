import { STARTER_AUTH_TEST } from './init-test-template.js';
import { CLI_VERSION } from './version.js';
import { TYPECHECK_TYPESCRIPT_VERSION } from './typecheck-version.js';
import { buildScaffoldGitignore, STARTER_VITE_VERSION } from './scaffold.js';
import { PROJECT_LINK_README, starterNameSlug, type InitScaffoldFile } from './init-scaffold.js';
import { INIT_AGENTS_MD, INIT_CLAUDE_MD } from './init-agent-guide.js';
import { ASSET_TYPES_FILE } from './init-asset-types.js';

const packageJson = (appName: string) => `{
  "name": ${JSON.stringify(starterNameSlug(appName).slice(0, 214) || 'somewhere-starter')},
  "private": true,
  "version": "0.1.0",
  "type": "module",
  "somewhere": { "cli_version": "${CLI_VERSION}", "project_name": ${JSON.stringify(appName)} },
  "scripts": {
    "dev": "npx -y @somewhere-cloud/cli dev",
    "test": "node tests/starter.mjs",
    "typecheck": "npx -y @somewhere-cloud/cli typecheck"
  },
  "dependencies": {
    "@somewhere-cloud/sdk": "0.14.6",
    "react": "19.2.7",
    "react-dom": "19.2.7"
  },
  "devDependencies": {
    "@somewhere-cloud/cli": "${CLI_VERSION}",
    "@types/react": "19.2.2",
    "@types/react-dom": "19.2.2",
    "typescript": "${TYPECHECK_TYPESCRIPT_VERSION}",
    "vite": "${STARTER_VITE_VERSION}"
  },
  "allowScripts": {
    "esbuild": true
  }
}
`;

const TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "isolatedModules": true,
    "jsx": "react-jsx"
  },
  "include": ["src", "api", "db", "types", "*.ts"]
}
`;

const APP = `export function App() {
  return (
    <main>
      <p className="eyebrow">somewhere.cloud starter</p>
      <h1>Start building your app.</h1>
      <p className="hint">Edit <code>src/App.tsx</code>, then deploy the raw source.</p>
    </main>
  );
}
`;

const MAIN = `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`;

const STYLES = `:root {
  font-family: Inter, ui-sans-serif, system-ui, sans-serif;
  color: #17201c;
  background: #edf4ef;
}

* { box-sizing: border-box; }
body { margin: 0; min-width: 320px; }
main { width: min(720px, calc(100% - 32px)); margin: 14vh auto; }
h1 { max-width: 660px; margin: 12px 0 24px; font-size: clamp(2.7rem, 8vw, 5.5rem); line-height: .94; letter-spacing: -.06em; }
.eyebrow { color: #14734c; font-weight: 750; text-transform: uppercase; letter-spacing: .12em; }
.hint { color: #4f665b; }
code { color: #0e6542; }
`;

const README = `# somewhere.cloud starter

${PROJECT_LINK_README}

Start with a React page and the SDK auth route at \`api/auth/[...path].ts\`.
Edit \`src/App.tsx\` to build your UI, or choose \`somewhere init --template auth\`
when you want generated sign-in screens.

Choose fitting declared access
before the first deploy: \`owner()\` for personal rows, \`group()\` for teams,
and \`anyOf()\` for combined access. For booking and help-desk rules, read:
\`somewhere docs sw.db --section provider-or-booker-and-owner-or-staff-recipes\`
To share your own rows with specific people, read:
\`somewhere docs declared-data --section per-owner-sharing\`

\`\`\`sh
somewhere typecheck
somewhere deploy
somewhere browser
\`\`\`

Deploy the raw source. The platform compiles it; do not create or deploy a
\`dist/\` or \`build/\` directory.
`;

export function createGreenTemplate(appName = 'somewhere-starter'): InitScaffoldFile[] {
  return [
    { path: '.gitignore', content: buildScaffoldGitignore() },
    STARTER_AUTH_TEST,
    { path: 'AGENTS.md', content: INIT_AGENTS_MD },
    { path: 'CLAUDE.md', content: INIT_CLAUDE_MD },
    { path: 'README.md', content: README },
    { path: 'package.json', content: packageJson(appName) },
    { path: 'tsconfig.json', content: TSCONFIG },
    {
      path: 'index.html',
      content: '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>somewhere.cloud starter</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n',
    },
    { path: 'src/App.tsx', content: APP },
    { path: 'src/main.tsx', content: MAIN },
    { path: 'src/styles.css', content: STYLES },
    { path: 'api/auth/[...path].ts', content: "export { somewhereAuth as default } from '@somewhere-cloud/sdk/server';\n" },
    ASSET_TYPES_FILE,
  ];
}
