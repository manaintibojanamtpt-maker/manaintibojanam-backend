import bodyParser from 'body-parser';
import type { RequestHandler } from 'express';

/**
 * Production JSON body parser that preserves the exact original request bytes
 * on `req.rawBody` before JSON parsing for HMAC-SHA256 webhook verification.
 */
export function createJsonRawBodyMiddleware(): RequestHandler {
  return bodyParser.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  });
}
