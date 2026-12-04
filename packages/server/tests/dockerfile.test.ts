import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { PROJECT_ROOT } from '../src/config.js';

describe('Dockerfile', () => {
  const dockerfilePath = resolve(PROJECT_ROOT, 'Dockerfile');

  it('exists', () => {
    expect(existsSync(dockerfilePath)).toBe(true);
  });

  it('uses node:22-alpine for every stage', () => {
    const content = readFileSync(dockerfilePath, 'utf-8');
    const fromLines = content.split('\n').filter((l) => l.startsWith('FROM '));
    expect(fromLines.length).toBe(2);
    for (const line of fromLines) {
      expect(line).toMatch(/^FROM node:22-alpine\b/);
    }
  });

  it('root package.json declares node >=22', () => {
    const pkg = JSON.parse(readFileSync(resolve(PROJECT_ROOT, 'package.json'), 'utf-8'));
    expect(pkg.engines?.node).toBe('>=22');
  });

  it('does not let empty VITE build args override frontend/.env', () => {
    // An `ENV VITE_X=$VITE_X` line sets the var to "" when no build arg is given,
    // and Vite then prefers that empty value over frontend/.env (blank page locally).
    const content = readFileSync(dockerfilePath, 'utf-8');
    expect(content).not.toMatch(/^ENV VITE_/m);
  });

  it('copies workspace packages', () => {
    const content = readFileSync(dockerfilePath, 'utf-8');
    expect(content).toContain('packages/shared');
    expect(content).toContain('packages/server');
  });

  it('exposes port 8001', () => {
    const content = readFileSync(dockerfilePath, 'utf-8');
    expect(content).toContain('EXPOSE 8001');
  });

  it('uses node entrypoint', () => {
    const content = readFileSync(dockerfilePath, 'utf-8');
    expect(content).toContain('node');
    expect(content).toContain('dist/web/app.js');
  });
});

describe('Project structure', () => {
  it('has watchlist.json', () => {
    expect(existsSync(resolve(PROJECT_ROOT, 'watchlist.json'))).toBe(true);
  });

  it('watchlist.json contains valid data', () => {
    const data = JSON.parse(readFileSync(resolve(PROJECT_ROOT, 'watchlist.json'), 'utf-8'));
    expect(Array.isArray(data)).toBe(true);
    expect(data.length).toBeGreaterThan(0);
    expect(data[0]).toHaveProperty('symbol');
  });

  it('has .env.example', () => {
    expect(existsSync(resolve(PROJECT_ROOT, '.env.example'))).toBe(true);
  });

  it('.env.example contains required keys', () => {
    const content = readFileSync(resolve(PROJECT_ROOT, '.env.example'), 'utf-8');
    expect(content).toContain('GEMINI_API_KEY');
    expect(content).toContain('FINNHUB_API_KEY');
    expect(content).toContain('DATABASE_URL');
    expect(content).toContain('MODEL');
  });
});
