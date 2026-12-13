#!/usr/bin/env node
import { resolve } from 'node:path';
import { install } from './expert/bin/setup.mjs';

// The repository installer shares the expert's configuration and smoke checks.
install({ npmRoot: resolve(import.meta.dirname, '../packages/leanlink-mcp') });
