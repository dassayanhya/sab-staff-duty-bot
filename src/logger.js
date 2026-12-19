'use strict';

const LEVELS = {
  INFO: 'INFO ',
  WARN: 'WARN ',
  ERROR: 'ERROR',
  DEBUG: 'DEBUG',
};

const TAGS = {
  BOOT: 'BOOT',
  DB: 'DB  ',
  BOT: 'BOT ',
  VC: 'VC  ',
  AFK: 'AFK ',
  WEB: 'WEB ',
};

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function serializeMeta(meta) {
  if (meta === undefined || meta === null) return '';
  if (meta instanceof Error) {
    return process.env.DEBUG === 'true' && meta.stack
      ? `\n${meta.stack}`
      : ` (${meta.message})`;
  }
  if (typeof meta === 'object') {
    try {
      return ` ${JSON.stringify(meta)}`;
    } catch {
      return '';
    }
  }
  return ` ${String(meta)}`;
}

function writeLog(level, tag, message, meta) {
  if (level === 'DEBUG' && process.env.DEBUG !== 'true') {
    return;
  }

  const levelLabel = LEVELS[level] || String(level).padEnd(5, ' ').slice(0, 5);
  const tagLabel = TAGS[tag] || String(tag).padEnd(4, ' ').slice(0, 4);
  const line = `[${formatTimestamp()}] [${levelLabel}] [${tagLabel}] ${message}${serializeMeta(meta)}`;

  if (level === 'ERROR') {
    console.error(line);
  } else if (level === 'WARN') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

const logger = {
  info: (tag, message, meta) => writeLog('INFO', tag, message, meta),
  warn: (tag, message, meta) => writeLog('WARN', tag, message, meta),
  error: (tag, message, meta) => writeLog('ERROR', tag, message, meta),
  debug: (tag, message, meta) => writeLog('DEBUG', tag, message, meta),
};

module.exports = logger;
