import { chromium } from 'playwright';
import { createBrowserQaServer } from './src/app.mjs';
import { modelChooser } from './src/qa.mjs';

const port = Number(process.env.PORT ?? 4173);
const allowedOrigins = new Set((process.env.QA_ALLOWED_ORIGINS ?? '').split(',').flatMap(raw => raw.trim() ? [new URL(raw.trim()).origin] : []));
const launch = () => chromium.launch({ headless: true, chromiumSandbox: true,
  ...(process.env.QA_CHROME_PATH ? { executablePath: process.env.QA_CHROME_PATH } : {}) });
const server = await createBrowserQaServer({ port, allowedOrigins, launch,
  choose: () => modelChooser(process.env.OPENAI_API_KEY, process.env.QA_DISCOVERY_MODEL?.trim() || undefined) });
server.listen(port, '127.0.0.1', () => console.log(`Browser QA on http://127.0.0.1:${port}`));
