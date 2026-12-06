import winston from 'winston';
import fs from 'fs';
import path from 'path';

const logsDir = path.join(process.cwd(), 'logs');
if (process.env.NODE_ENV !== 'test') fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });

const parsePositiveInteger = (value: string | undefined, fallback: number) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const maxFileSize = parsePositiveInteger(process.env.LOG_MAX_FILE_SIZE_BYTES, 5 * 1024 * 1024);
const maxFiles = parsePositiveInteger(process.env.LOG_MAX_FILES, 5);

const sink = winston.createLogger({
    silent: process.env.NODE_ENV === 'test',
    level: process.env.LOG_LEVEL || 'info',
    format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
    transports:
        process.env.NODE_ENV === 'test' || process.env.SNOOJOTE_LINK_GUARD === '1'
            ? [new winston.transports.Console()]
            : [
                  new winston.transports.Console(),
                  new winston.transports.File({
                      filename: path.join(logsDir, 'error.log'),
                      options: { flags: 'a', mode: 0o600 },
                      level: 'error',
                      maxFiles,
                      maxsize: maxFileSize,
                      tailable: true,
                  }),
                  new winston.transports.File({
                      filename: path.join(logsDir, 'combined.log'),
                      options: { flags: 'a', mode: 0o600 },
                      maxFiles,
                      maxsize: maxFileSize,
                      tailable: true,
                  }),
              ],
});

export function redactSecrets(value: string, secrets: (string | undefined)[]): string {
    for (const secret of secrets) if (secret) value = value.split(secret).join('[REDACTED]');
    return value;
}

const counts = [
    'attempt',
    'attempts',
    'commandCount',
    'guildCount',
    'userCount',
    'migratedCount',
    'recovered',
    'scanned',
    'failed',
    'skipped',
    'candidates',
    'failures',
    'finalEstimateMs',
];
const flags = ['match', 'shadow', 'inviteAttributed'];
const systemCodes = new Set([
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ENOENT',
    'EACCES',
    'ENOSPC',
    'SQLITE_BUSY',
    'SQLITE_CONSTRAINT',
]);

// Read only own data properties. Even a library error can contain getters,
// request bodies, interaction URLs, headers, stack traces and nested causes.
function field(value: unknown, key: string): unknown {
    if (!value || typeof value !== 'object') return;
    try {
        return Object.getOwnPropertyDescriptor(value, key)?.value;
    } catch {
        return;
    }
}

// Filter before Winston. Its normal metadata merge appends error.message
// to the event label and can expose the raw payload to every transport.
export function safeLogEvent(
    message: unknown,
    metadata?: unknown,
): { message: string } & Record<string, string | number | boolean> {
    const event: Record<string, string | number | boolean> = {};
    for (const key of counts) {
        const value = field(metadata, key);
        if (
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0 &&
            value <= 2 ** 31
        )
            event[key] = value;
    }
    for (const key of flags) {
        const value = field(metadata, key);
        if (typeof value === 'boolean') event[key] = value;
    }
    const revision = field(metadata, 'revision');
    if (typeof revision === 'string' && /^[a-f0-9]{40}$/.test(revision)) event.revision = revision;
    const error = field(metadata, 'error') ?? field(metadata, 'reason') ?? metadata ?? message;
    const code = field(error, 'code');
    if (
        (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 999999) ||
        (typeof code === 'string' && systemCodes.has(code))
    )
        event.errorCode = code;
    const status = field(error, 'status');
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599)
        event.httpStatus = status;
    const label = typeof message === 'string' ? message : 'Unlabelled event';
    return {
        message: redactSecrets(label, [process.env.TOKEN, process.env.GROQ_API_KEY])
            .replace(/(?:https?:\/\/|discord\.gg\/)\S+/gi, '[URL]')
            .replace(/[\r\n\u2028\u2029]/g, ' ')
            .slice(0, 256),
        ...event,
    };
}

function write(level: string) {
    return (message: string, metadata?: unknown) => {
        sink.log({ level, ...safeLogEvent(message, metadata) });
    };
}

export default {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    once: sink.once.bind(sink),
    end: sink.end.bind(sink),
};
