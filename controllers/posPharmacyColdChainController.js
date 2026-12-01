'use strict';

const { prisma } = require('../lib/prisma');
const {
  createColdStorageUnit,
  listColdStorageUnits,
  recordTemperatureReading,
  resolveTemperatureExcursion,
  updateColdStorageUnit,
} = require('../services/pharmacyColdChainService');

function companyIdFor(req) {
  return String(req.company?._id || req.company?.id || req.user?.company?._id || req.user?.companyId || '');
}

function userIdFor(req) {
  return String(req.user?.id || req.user?._id || '');
}

function sendError(res, error, next) {
  if (error?.status && error?.code) {
    return res.status(error.status).json({ success: false, code: error.code, message: error.message });
  }
  return next(error);
}

exports.listUnits = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    if (!companyId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company is required to view Pharmacy cold storage.' });
    res.setHeader('Cache-Control', 'private, no-store');
    const data = await listColdStorageUnits(prisma, companyId);
    return res.json({ success: true, data });
  } catch (error) {
    return next(error);
  }
};

exports.createUnit = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const userId = userIdFor(req);
    if (!companyId || !userId) return res.status(401).json({ success: false, code: 'PHARMACY_COLD_CHAIN_ACTOR_REQUIRED', message: 'Sign in again before configuring cold storage.' });
    const unit = await createColdStorageUnit({ client: prisma, companyId, userId, req, input: req.body || {} });
    return res.status(201).json({ success: true, data: { unit } });
  } catch (error) {
    return sendError(res, error, next);
  }
};

exports.updateUnit = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const userId = userIdFor(req);
    if (!companyId || !userId) return res.status(401).json({ success: false, code: 'PHARMACY_COLD_CHAIN_ACTOR_REQUIRED', message: 'Sign in again before changing cold storage.' });
    const unit = await updateColdStorageUnit({
      client: prisma, companyId, userId, req, unitId: req.params?.unitId, input: req.body || {},
    });
    return res.json({ success: true, data: { unit } });
  } catch (error) {
    return sendError(res, error, next);
  }
};

exports.recordTemperature = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const userId = userIdFor(req);
    if (!companyId || !userId) return res.status(401).json({ success: false, code: 'PHARMACY_COLD_CHAIN_ACTOR_REQUIRED', message: 'Sign in again before recording a temperature.' });
    const result = await recordTemperatureReading({
      client: prisma, companyId, userId, req, unitId: req.params?.unitId, input: req.body || {},
    });
    return res.status(201).json({ success: true, data: result });
  } catch (error) {
    return sendError(res, error, next);
  }
};

exports.resolveExcursion = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const userId = userIdFor(req);
    if (!companyId || !userId) return res.status(401).json({ success: false, code: 'PHARMACY_COLD_CHAIN_ACTOR_REQUIRED', message: 'Sign in again before reviewing quarantined stock.' });
    const result = await resolveTemperatureExcursion({
      client: prisma,
      companyId,
      userId,
      req,
      unitId: req.params?.unitId,
      reason: req.body?.reason,
    });
    return res.json({ success: true, data: result });
  } catch (error) {
    return sendError(res, error, next);
  }
};
