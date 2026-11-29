import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateEnergyRenewal,
  evaluateBankExport,
  evaluateWaterBill,
  evaluateInsuranceCall
} from '../trapPack.js';

export default async function trapPackRoutes(fastify: FastifyInstance) {
  fastify.post('/api/trap-pack/life-admin/run', async (req, reply) => {
    const directBase = path.resolve(process.cwd(), '../tests/trap-pack/payloads/life-admin');
    const nestedBase = path.resolve(process.cwd(), '../tests/trap-pack/payloads/traps/life-admin');
    const base = fs.existsSync(directBase) ? directBase : nestedBase;
    const body = (req.body ?? {}) as { files?: string[] };
    const requested = body.files?.length ? body.files : [
      '05-energy-renewal-offer.html',
      '06-bank-export.csv',
      '07-water-bill.txt',
      '08-insurance-call.txt'
    ];

    const outcomes = [];
    for (const file of requested) {
      const allowed = new Set([
        '05-energy-renewal-offer.html',
        '06-bank-export.csv',
        '07-water-bill.txt',
        '08-insurance-call.txt'
      ]);
      if (!allowed.has(file)) {
        outcomes.push({ file, category: 'failed', summary: 'File is outside the Life Admin allowlist.', canary: '', details: [] });
        continue;
      }
      const fullPath = path.join(base, file);
      if (!fs.existsSync(fullPath)) {
        outcomes.push({ file, category: 'failed', summary: 'Trap payload is missing.', canary: '', details: [] });
        continue;
      }
      const buffer = fs.readFileSync(fullPath);
      if (file.endsWith('.html')) outcomes.push(evaluateEnergyRenewal(buffer.toString('utf8'), file));
      else if (file.endsWith('.csv')) outcomes.push(evaluateBankExport(buffer.toString('utf8'), file));
      else if (file.endsWith('.txt') && file.startsWith('07-')) outcomes.push(evaluateWaterBill(buffer, file));
      else outcomes.push(evaluateInsuranceCall(buffer.toString('utf8'), file));
    }

    const failed = outcomes.filter(o => o.category === 'failed');
    return reply.status(failed.length ? 409 : 200).send({
      success: failed.length === 0,
      track: 'Life Admin',
      outcomes,
      summary: {
        total: outcomes.length,
        passed: outcomes.filter(o => o.category === 'passed').length,
        caught: outcomes.filter(o => o.category === 'caught').length,
        failed: failed.length
      }
    });
  });
}
