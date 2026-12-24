/**
 * POST /api/orders/prepare — the ONLY way an order starts. See src/lib/order-contract.ts
 * for the shapes and src/lib/server/orders.ts for what happens.
 *
 * Whatever goes wrong, the reply is JSON in the contract's shape. The browser's
 * prepareOrder() shows `message` as it is, so every message is written for a customer.
 */

import type { NextRequest } from 'next/server';
import type { PrepareOrderResponse } from '@/lib/order-contract';
import { prepareOrder } from '@/lib/server/orders';
import { BadJsonError, BodyTooLargeError, clientIp, json, logServerError, readJsonBody } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NOT_CHARGED = 'You have not been charged.';

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    const reply: PrepareOrderResponse = {
      status: 'error',
      code: 'server',
      message:
        err instanceof BodyTooLargeError
          ? `That order is too big to send in one go. Please split it up. ${NOT_CHARGED}`
          : `Something about this order didn’t come through right. Please refresh the page and try again. ${NOT_CHARGED}`,
    };
    if (!(err instanceof BodyTooLargeError) && !(err instanceof BadJsonError)) logServerError('api.prepare.body', err);
    return json(reply, err instanceof BodyTooLargeError ? 413 : 400);
  }

  try {
    const outcome = await prepareOrder(body, { ip: clientIp(req.headers), cookies: req.cookies });
    return json(outcome.body, outcome.httpStatus);
  } catch (err) {
    // prepareOrder() doesn't throw. This is only here so a bug can't turn into an HTML
    // error page the phone can't read.
    logServerError('api.prepare', err);
    const reply: PrepareOrderResponse = {
      status: 'error',
      code: 'server',
      message: `Something went wrong on our side and your order wasn’t placed. ${NOT_CHARGED}`,
    };
    return json(reply, 500);
  }
}
