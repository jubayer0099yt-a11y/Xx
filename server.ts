import 'dotenv/config';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';

import { authenticateAdminRequest } from './api/_lib/auth.js';
import { subscribeContactInboxEvents } from './api/_lib/events.js';
import { sendJson, setNoStoreHeaders } from './api/_lib/http.js';
import { readContactMessages } from './api/_lib/storage.js';
import adminStatusHandler from './api/admin/status.js';
import adminSetupHandler from './api/admin/setup.js';
import adminLoginHandler from './api/admin/login.js';
import adminSessionHandler from './api/admin/session.js';
import adminLogoutHandler from './api/admin/logout.js';
import adminResetHandler from './api/admin/reset.js';
import adminMessagesHandler from './api/admin/messages/index.js';
import adminMessageByIdHandler from './api/admin/messages/[id].js';
import contactHandler from './api/contact.js';
import visitorsHandler from './api/visitors/index.js';
import visitorsHitHandler from './api/visitors/hit.js';

async function startServer() {
  const app = express();
  const PORT = process.env.PORT || 3000;
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '16kb' }));

  // Mount identical Vercel Function handlers for local / full-stack Node runtime
  app.all('/api/visitors', (req, res) => void visitorsHandler(req, res));
  app.all('/api/visitors/hit', (req, res) => void visitorsHitHandler(req, res));
  app.all('/api/contact', (req, res) => void contactHandler(req, res));

  app.all('/api/admin/status', (req, res) => void adminStatusHandler(req, res));
  app.all('/api/admin/setup', (req, res) => void adminSetupHandler(req, res));
  app.all('/api/admin/login', (req, res) => void adminLoginHandler(req, res));
  app.all('/api/admin/reset', (req, res) => void adminResetHandler(req, res));
  app.all('/api/admin/session', (req, res) => void adminSessionHandler(req, res));
  app.all('/api/admin/logout', (req, res) => void adminLogoutHandler(req, res));
  app.all('/api/admin/messages', (req, res) => void adminMessagesHandler(req, res));
  app.all('/api/admin/messages/:id', (req, res) => void adminMessageByIdHandler(req, res));

  app.get('/api/admin/stream', (req, res) => {
    setNoStoreHeaders(res);
    const session = authenticateAdminRequest(req);
    if (!session) {
      return sendJson(res, 401, { ok: false, error: 'Authentication required.' });
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const snapshot = readContactMessages().sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    sendEvent({ type: 'snapshot', messages: snapshot });

    const unsubscribe = subscribeContactInboxEvents((event) => {
      sendEvent(event);
    });

    const heartbeatId = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeatId);
      unsubscribe();
    });
  });

  // Vite middleware for dev or static for production
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(process.cwd(), 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(process.cwd(), 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
