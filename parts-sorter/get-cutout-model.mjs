// One-time download of the Cutout Studio model (SlimSAM) into models\ in this folder.
// After this, Cutout Studio runs fully offline and never downloads anything by itself.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env, SamModel, AutoProcessor } from '@huggingface/transformers';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'Xenova/slimsam-77-uniform';

env.cacheDir = path.join(ROOT, 'models');
console.log(`Getting ${MODEL} into models\\ (one time) ...`);
await SamModel.from_pretrained(MODEL, { dtype: 'fp32' });
await AutoProcessor.from_pretrained(MODEL);
console.log('Done. Cutout Studio is ready to use.');
