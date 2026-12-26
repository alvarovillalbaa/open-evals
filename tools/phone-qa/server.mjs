import { createPhoneQaServer } from './src/app.mjs';
import { createTelephony } from './src/telephony.mjs';
import { normalizePhone } from './src/trajectory.mjs';

const port = Number(process.env.PORT ?? 4174);
const allowed = new Set((process.env.QA_ALLOWED_NUMBERS ?? '').split(',').filter(Boolean).map(value => normalizePhone(value.trim())));
const telephony = createTelephony({ account: process.env.TWILIO_ACCOUNT_SID, token: process.env.TWILIO_AUTH_TOKEN,
  from: process.env.TWILIO_FROM_NUMBER, relayUrl: process.env.TWILIO_RELAY_URL });
const server = await createPhoneQaServer({ port, allowed, queueCall: telephony.queueCall, discoveryEnabled: Boolean(process.env.OPENAI_API_KEY) });
server.on('upgrade', telephony.upgrade);
server.listen(port, '127.0.0.1', () => console.log(`Phone QA on http://127.0.0.1:${port}`));
