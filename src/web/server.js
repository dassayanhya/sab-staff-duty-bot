'use strict';

const path = require('path');
const express = require('express');
const logger = require('../logger');
const { createRoutes } = require('./routes');

function createWebServer(discordClient = null) {
  const app = express();

  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  app.set('discordClient', discordClient);

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/static', express.static(path.join(__dirname, 'views', 'public')));

  app.use('/', createRoutes(discordClient));

  // 404 handler
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Endpoint not found' });
    }
    return res.status(404).redirect('/');
  });

  // Error handler
  app.use((err, req, res, _next) => {
    logger.error('WEB', `Unhandled error on ${req.method} ${req.originalUrl}.`, err);
    if (req.path.startsWith('/api/')) {
      return res.status(500).json({ error: 'Internal server error' });
    }
    return res.status(500).send('Internal server error');
  });

  return app;
}

function resolveBindAddress() {
  const env = process.env.NODE_ENV || 'development';
  const port = Number(process.env.PORT) || 3000;
  const host = env === 'production' ? (process.env.HOST || '0.0.0.0') : '127.0.0.1';
  return { env, host, port };
}

function startWebServer(discordClient = null) {
  const app = createWebServer(discordClient);
  const { env, host, port } = resolveBindAddress();

  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      logger.info('WEB', `Dashboard listening at http://${host}:${port} (mode: ${env}).`);
      resolve(server);
    });

    server.on('error', (err) => {
      logger.error('WEB', `Failed to bind web server on ${host}:${port}.`, err);
      reject(err);
    });
  });
}

module.exports = {
  createWebServer,
  startWebServer,
  resolveBindAddress,
};
