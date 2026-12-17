import { createApp } from './app.js';
import { migrateSchema } from './db.js';

const port = Number(process.env.PORT || 4100);
await migrateSchema();
createApp().listen(port, () => console.log(`IEFMS API on http://localhost:${port} (auth mode: ${process.env.AUTH_MODE || 'dev'})`));
