import { createProxy } from '../src/proxy.mjs';

createProxy().listen(3128, '0.0.0.0');
