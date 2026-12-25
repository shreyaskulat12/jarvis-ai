import { EventEmitter } from 'node:events';
import type { ConnectionLogEvent } from './types.js';
import { redactSecretsInString } from './validation.js';

export class JarvisLogger extends EventEmitter {
  private readonly buffer: ConnectionLogEvent[] = [];
  private readonly maxBuffer: number;

  constructor(maxBuffer = 300) {
    super();
    this.maxBuffer = maxBuffer;
  }

  private push(level: ConnectionLogEvent['level'], scope: string, message: string, serverId?: string): void {
    const entry: ConnectionLogEvent = {
      timestamp: new Date().toISOString(),
      level,
      scope,
      message: redactSecretsInString(message),
      ...(serverId ? { serverId } : {}),
    };
    this.buffer.push(entry);
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.splice(0, this.buffer.length - this.maxBuffer);
    }
    this.emit('log', entry);
  }

  info(scope: string, message: string, serverId?: string): void {
    this.push('info', scope, message, serverId);
  }

  warn(scope: string, message: string, serverId?: string): void {
    this.push('warn', scope, message, serverId);
  }

  error(scope: string, message: string, serverId?: string): void {
    this.push('error', scope, message, serverId);
  }

  getRecent(limit = 100): ConnectionLogEvent[] {
    return this.buffer.slice(-limit);
  }

  clear(): void {
    this.buffer.length = 0;
  }
}
