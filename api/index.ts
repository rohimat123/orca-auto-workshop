import express from 'express';
import { registerDiscordRoutes } from '../src/server/discordRoutes.js';

const app = express();
app.set('trust proxy', 1);
app.use(
  express.json({
    limit: '64kb',
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

registerDiscordRoutes(app);

export default app;
