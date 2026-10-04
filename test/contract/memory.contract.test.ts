import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { repositoryContract } from './repository.contract.ts';

repositoryContract('memory', (clock, ids) => new MemoryEngine(clock, ids));
