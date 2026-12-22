import { Hono } from 'hono';
import {
  checkCpscCertificate,
  checkFdaRegulated,
  checkEudr,
  verifyHsCode,
  predictHtsCode,
  checkProductCompliance,
  generateGccCertificate,
  TradeInputError,
  TradeGccIncompleteError,
} from '../scraper.js';
import {
  CpscCertificateCheckRequestSchema,
  FdaRegulatedCheckRequestSchema,
  EudrCheckRequestSchema,
  VerifyHsCodeRequestSchema,
  PredictHtsCodeRequestSchema,
  ProductComplianceRequestSchema,
  GenerateGccCertificateRequestSchema,
} from '../types.js';
import { failureResponse, formatError } from './utils.js';
import { errorMessage } from '../errors.js';

export const tradeRoutes = new Hono();

// 米国CPSC適合証明書 eFiling義務化判定 (POST /trade/cpsc-check)
tradeRoutes.post('/trade/cpsc-check', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = CpscCertificateCheckRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'htsCode and targetAge are required for CPSC certificate check', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await checkCpscCertificate(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TradeInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'CPSC certificate check failed', 'TRADE_ERROR', 500);
  }
});

// 米国FDA規制対象 簡易判定 (POST /trade/fda-check)
tradeRoutes.post('/trade/fda-check', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = FdaRegulatedCheckRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'htsCode is required for FDA regulation check', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = checkFdaRegulated(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TradeInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'FDA regulation check failed', 'TRADE_ERROR', 500);
  }
});

// EU の森林破壊防止規則（EUDR）の対象かの判定 (POST /trade/eudr-check)
tradeRoutes.post('/trade/eudr-check', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = EudrCheckRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'cnCode is required for EUDR check', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    return c.json(checkEudr(parsed.data));
  } catch (err) {
    if (err instanceof TradeInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'EUDR check failed', 'TRADE_ERROR', 500);
  }
});

// HTS/HSコード実在確認・検証 (POST /trade/hs-verify)
tradeRoutes.post('/trade/hs-verify', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = VerifyHsCodeRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'hsCode and productDescription are required for HS code verification', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await verifyHsCode(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TradeInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'HTS code verification failed', 'TRADE_ERROR', 500);
  }
});

// HTS/HSコード商品情報からの推測 (POST /trade/hs-predict)
tradeRoutes.post('/trade/hs-predict', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = PredictHtsCodeRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'productName is required for HTS code prediction', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await predictHtsCode(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TradeInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'HTS code prediction failed', 'TRADE_ERROR', 500);
  }
});

// 商品統合コンプライアンス一括判定 (POST /trade/compliance)
tradeRoutes.post('/trade/compliance', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = ProductComplianceRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid product compliance parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await checkProductCompliance(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TradeInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Product compliance check failed', 'TRADE_ERROR', 500);
  }
});

// 米国CPSC 一般適合証明書 (GCC: 16 CFR Part 1110) 自動生成 & 通関保留パッケージ出力 (POST /trade/gcc-generate)
tradeRoutes.post('/trade/gcc-generate', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = GenerateGccCertificateRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid GCC generation parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await generateGccCertificate(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TradeGccIncompleteError) {
      return formatError(c, err.message, err.code, 422, false, err.details);
    }
    if (err instanceof TradeInputError) return formatError(c, err.message, err.code, 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'GCC certificate generation failed', 'TRADE_ERROR', 500);
  }
});
