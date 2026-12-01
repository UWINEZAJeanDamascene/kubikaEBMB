const StockBatch = require('../models/StockBatch');
const Product = require('../models/Product');
const Warehouse = require('../models/Warehouse');
const StockSerialNumber = require('../models/StockSerialNumber');
const StockMovement = require('../models/StockMovement');
const { dbClient } = require('../lib/prisma');
const { isValidExpiryDate } = require('../services/pharmacyBatchSafetyService');
const { parseBoundedPage, QuerySafetyError } = require('../utils/querySafety');
const { getReadContext } = require('../lib/readContext');

const STOCK_BATCH_LIST_SELECT = [
  '_id', 'company', 'batchNo', 'product', 'warehouse', 'qtyReceived', 'qtyOnHand', 'reservedQuantity',
  'unitCost', 'manufactureDate', 'expiryDate', 'lotNumber', 'recallStatus', 'isQuarantined', 'quarantineReason', 'notes',
  'pharmacyPriceCeiling',
  'createdAt', 'updatedAt'
].join(' ');

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// @access  Private
exports.getStockBatches = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const { product, warehouse, search, isQuarantined, recallStatus, page = 1, limit = 50, expiryPriority } = req.query;

    const query = { company: companyId };

    if (product) query.product = product;
    if (warehouse) query.warehouse = warehouse;
    if (isQuarantined === 'true' || isQuarantined === 'false') query.isQuarantined = isQuarantined === 'true';
    if (['active', 'recalled', 'closed'].includes(String(recallStatus || '').toLowerCase())) {
      query.recallStatus = String(recallStatus).toLowerCase();
    }

    // Search across batch identifiers and the related medicine, while keeping
    // the company boundary on both lookups.
    const searchText = String(search || '').trim().slice(0, 120);
    if (searchText) {
      const searchRegex = new RegExp(escapeRegex(searchText), 'i');
      const matchingProducts = await Product.find({
        company: companyId,
        $or: [{ name: searchRegex }, { sku: searchRegex }],
      }).select('_id').limit(100).lean();
      query.$or = [
        { batchNo: searchRegex },
        { lotNumber: searchRegex },
        { product: { $in: matchingProducts.map((item) => item._id) } },
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const pageSize = parseInt(limit);
    const batchSort = expiryPriority === 'true'
      ? { expiryDate: { sort: 'asc', nulls: 'last' }, createdAt: -1 }
      : { createdAt: -1 };

    const [batches, total] = await Promise.all([
      StockBatch.find(query)
        .select(STOCK_BATCH_LIST_SELECT)
        .populate('product', 'name sku trackingType customFields')
        .populate('warehouse', 'name code')
        .sort(batchSort)
        .skip(skip)
        .limit(pageSize)
        .lean(),
      StockBatch.countDocuments(query)
    ]);

    res.status(200).json({
      success: true,
      data: batches,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    next(error);
  }
};

// @access  Private
exports.getStockBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const batch = await StockBatch.findOne({ _id: req.params.id, company: companyId })
      .populate('product', 'name sku trackingType unit customFields')
      .populate('warehouse', 'name code')
      .populate('grn', 'referenceNo receivedDate')
      .lean();

    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }

    res.status(200).json({ success: true, data: batch });
  } catch (error) {
    next(error);
  }
};

// @access  Private (admin, stock_manager)
exports.createStockBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const { batchNo, product, warehouse, grn, qtyReceived, qtyOnHand, unitCost, manufactureDate, expiryDate, lotNumber, recallStatus, isQuarantined, notes } = req.body;

    if (Number(qtyReceived || 0) !== 0 || Number(qtyOnHand || 0) !== 0) {
      return res.status(400).json({ success: false, code: 'BATCH_RECEIPT_REQUIRED', message: 'Batch quantities must be created through a stock receipt or opening stock transaction.' });
    }

    // Validate product exists and tracks batches
    const productDoc = await Product.findOne({ _id: product, company: companyId });
    if (!productDoc) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    if (productDoc.trackingType !== 'batch' && !productDoc.trackBatch) {
      return res.status(400).json({ success: false, message: 'Product does not track batches' });
    }
    if (productDoc.customFields?.pharmacy && !isValidExpiryDate(expiryDate)) {
      return res.status(422).json({ success: false, code: 'PHARMACY_BATCH_EXPIRY_REQUIRED', message: 'A valid expiry date is required for every Pharmacy batch.' });
    }
    if (manufactureDate && expiryDate && new Date(expiryDate) <= new Date(manufactureDate)) {
      return res.status(422).json({ success: false, code: 'BATCH_EXPIRY_INVALID', message: 'Expiry date must be after manufacture date.' });
    }
    if (recallStatus !== undefined && !['active', 'recalled', 'closed'].includes(String(recallStatus).toLowerCase())) {
      return res.status(422).json({ success: false, code: 'BATCH_RECALL_STATUS_INVALID', message: 'Recall status must be active, recalled, or closed.' });
    }

    // Validate warehouse exists
    const warehouseDoc = await Warehouse.findOne({ _id: warehouse, company: companyId });
    if (!warehouseDoc) {
      return res.status(404).json({ success: false, message: 'Warehouse not found' });
    }

    // Check for duplicate batch
    const existingBatch = await StockBatch.findOne({
      company: companyId,
      product,
      warehouse,
      batchNo: batchNo.toUpperCase()
    });

    if (existingBatch) {
      return res.status(400).json({ success: false, message: 'Batch with this number already exists for this product in this warehouse' });
    }

    const batch = await StockBatch.create({
      company: companyId,
      batchNo: batchNo.toUpperCase(),
      product,
      warehouse,
      grn: grn || null,
      qtyReceived: qtyReceived || 0,
      qtyOnHand: qtyOnHand !== undefined ? qtyOnHand : (qtyReceived || 0),
      unitCost: unitCost || 0,
      manufactureDate: manufactureDate || null,
      expiryDate: expiryDate || null,
      lotNumber: lotNumber ? String(lotNumber).trim().slice(0, 80) : null,
      recallStatus: String(recallStatus || 'active').toLowerCase(),
      isQuarantined: isQuarantined || false,
      notes: notes || null
    });

    await batch.populate([
      { path: 'product', select: 'name sku trackingType customFields' },
      { path: 'warehouse', select: 'name code' },
      { path: 'grn', select: 'referenceNo' }
    ]);

    res.status(201).json({ success: true, data: batch });
  } catch (error) {
    next(error);
  }
};

// @access  Private (admin, stock_manager)
exports.updateStockBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const { batchNo, qtyOnHand, unitCost, manufactureDate, expiryDate, lotNumber, recallStatus, isQuarantined, notes, pharmacyPriceCeiling } = req.body;

    let batch = await StockBatch.findOne({ _id: req.params.id, company: companyId });

    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }

    const productDoc = await Product.findOne({ _id: batch.product, company: companyId }).select('customFields trackingType trackBatch').lean();
    const isPharmacyMedicine = Boolean(productDoc?.customFields?.pharmacy);

    if (qtyOnHand !== undefined && Number(qtyOnHand) !== Number(batch.qtyOnHand)) {
      return res.status(400).json({
        success: false,
        code: 'BATCH_QUANTITY_MOVEMENT_REQUIRED',
        message: 'Batch on-hand quantity is controlled by stock movements. Create a receipt or stock adjustment to change it.',
      });
    }
    if (batchNo && batchNo.toUpperCase() !== batch.batchNo) {
      return res.status(400).json({ success: false, code: 'BATCH_IDENTITY_IMMUTABLE', message: 'Batch numbers are immutable after receipt to preserve traceability.' });
    }
    if (unitCost !== undefined && Number(unitCost) !== Number(batch.unitCost)) {
      return res.status(400).json({ success: false, code: 'BATCH_COST_IMMUTABLE', message: 'Batch cost is fixed at receipt. Record a cost adjustment through the approved accounting workflow.' });
    }
    const nextManufactureDate = manufactureDate !== undefined ? manufactureDate : batch.manufactureDate;
    const nextExpiryDate = expiryDate !== undefined ? expiryDate : batch.expiryDate;
    if (isPharmacyMedicine && ((productDoc.trackingType !== 'batch' && !productDoc.trackBatch) || !isValidExpiryDate(nextExpiryDate))) {
      return res.status(422).json({ success: false, code: 'PHARMACY_BATCH_EXPIRY_REQUIRED', message: 'A Pharmacy batch must retain batch tracking and a valid expiry date.' });
    }
    if (nextManufactureDate && nextExpiryDate && new Date(nextExpiryDate) <= new Date(nextManufactureDate)) {
      return res.status(422).json({ success: false, code: 'BATCH_EXPIRY_INVALID', message: 'Expiry date must be after manufacture date.' });
    }
    if (recallStatus !== undefined && !['active', 'recalled', 'closed'].includes(String(recallStatus).toLowerCase())) {
      return res.status(422).json({ success: false, code: 'BATCH_RECALL_STATUS_INVALID', message: 'Recall status must be active, recalled, or closed.' });
    }
    if (pharmacyPriceCeiling !== undefined) {
      if (!isPharmacyMedicine) {
        return res.status(422).json({ success: false, code: 'PHARMACY_PRICE_PRODUCT_REQUIRED', message: 'A Pharmacy price ceiling can only be set for a product configured as a Pharmacy medicine.' });
      }
      const value = pharmacyPriceCeiling == null || pharmacyPriceCeiling === '' ? null : Number(pharmacyPriceCeiling);
      if (value != null && (!Number.isFinite(value) || value <= 0 || value > 1_000_000_000 || Math.abs(value * 100 - Math.round(value * 100)) > 0.000001)) {
        return res.status(422).json({ success: false, code: 'PHARMACY_BATCH_PRICE_CEILING_INVALID', message: 'Enter a positive regulated ceiling in RWF with up to two decimal places, or clear the field.' });
      }
      batch.pharmacyPriceCeiling = value;
    }

    // Update fields
    if (manufactureDate !== undefined) batch.manufactureDate = manufactureDate;
    if (expiryDate !== undefined) batch.expiryDate = expiryDate;
    if (lotNumber !== undefined) batch.lotNumber = lotNumber ? String(lotNumber).trim().slice(0, 80) : null;
    if (recallStatus !== undefined) batch.recallStatus = String(recallStatus).toLowerCase();
    if (isQuarantined !== undefined) batch.isQuarantined = isQuarantined;
    if (notes !== undefined) batch.notes = notes;

    await batch.save();

    await batch.populate([
      { path: 'product', select: 'name sku trackingType customFields' },
      { path: 'warehouse', select: 'name code' },
      { path: 'grn', select: 'referenceNo' }
    ]);

    res.status(200).json({ success: true, data: batch });
  } catch (error) {
    next(error);
  }
};

// @access  Private (admin, stock_manager)
exports.deleteStockBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;

    const batch = await StockBatch.findOne({ _id: req.params.id, company: companyId });

    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }

    // Check if batch has quantity
    if (Number(batch.qtyOnHand) > 0 || Number(batch.qtyReceived) > 0) {
      return res.status(400).json({ success: false, message: 'Received batch history is retained for traceability and cannot be deleted.' });
    }

    const linkedSerialCount = await StockSerialNumber.countDocuments({ company: companyId, batch: batch._id });
    if (linkedSerialCount > 0) {
      return res.status(409).json({
        success: false,
        code: 'BATCH_HAS_SERIAL_HISTORY',
        message: 'This batch has serial-number traceability history and cannot be deleted.',
      });
    }

    await batch.deleteOne();

    res.status(200).json({ success: true, message: 'Batch deleted successfully' });
  } catch (error) {
    next(error);
  }
};

// @access  Private
exports.getExpiringBatches = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const parsedDays = Number.parseInt(String(req.query.days ?? '30'), 10);
    const days = Number.isInteger(parsedDays) ? Math.min(365, Math.max(0, parsedDays)) : 30;
    const { warehouse } = req.query;

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() + parseInt(days));

    const query = {
      company: companyId,
      expiryDate: { $lte: cutoffDate },
      qtyOnHand: { $gt: 0 },
    };

    if (warehouse) query.warehouse = warehouse;

    const batches = await StockBatch.find(query)
        .populate('product', 'name sku customFields')
      .populate('warehouse', 'name code')
      .sort({ expiryDate: 1 })
      .lean();

    res.status(200).json({ success: true, data: batches });
  } catch (error) {
    next(error);
  }
};

// @access  Private
exports.quarantineStockBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const { isQuarantined } = req.body;

    if (typeof isQuarantined !== 'boolean') {
      return res.status(400).json({
        success: false,
        code: 'BATCH_QUARANTINE_STATE_REQUIRED',
        message: 'Provide isQuarantined as true or false.',
      });
    }

    const current = await StockBatch.findOne({ _id: req.params.id, company: companyId });
    if (!current) return res.status(404).json({ success: false, message: 'Batch not found' });
    if (!isQuarantined && current.quarantineReason === 'temperature_excursion') {
      return res.status(409).json({
        success: false,
        code: 'PHARMACY_COLD_CHAIN_REVIEW_REQUIRED',
        message: 'This batch was held after a cold-chain excursion. Resolve the storage-unit review before releasing it.',
      });
    }
    if (!isQuarantined && String(current.recallStatus || '').toLowerCase() === 'recalled') {
      return res.status(409).json({
        success: false,
        code: 'BATCH_RECALL_CLEARANCE_REQUIRED',
        message: 'Clear the batch recall before removing quarantine.',
      });
    }
    const batch = await StockBatch.findOneAndUpdate(
      { _id: req.params.id, company: companyId },
      { $set: {
        isQuarantined,
        quarantineReason: isQuarantined ? 'manual' : null,
      } },
      { new: true }
    ).populate('product', 'name sku customFields');

    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }

    res.status(200).json({ success: true, data: batch });
  } catch (error) {
    next(error);
  }
};

exports.setBatchRecall = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const recallStatus = String(req.body?.recallStatus || '').trim().toLowerCase();
    const reason = String(req.body?.reason || '').trim();
    if (!['active', 'recalled', 'closed'].includes(recallStatus)) {
      return res.status(422).json({
        success: false,
        code: 'BATCH_RECALL_STATUS_INVALID',
        message: 'Recall status must be active, recalled, or closed.',
      });
    }
    if (reason.length < 3 || reason.length > 500) {
      return res.status(422).json({
        success: false,
        code: 'BATCH_RECALL_REASON_REQUIRED',
        message: 'Enter a recall or recall-clear reason between 3 and 500 characters.',
      });
    }
    const actorId = req.user?.id || req.user?._id;
    if (!actorId) {
      return res.status(403).json({
        success: false,
        code: 'BATCH_RECALL_ACTOR_REQUIRED',
        message: 'An authenticated user is required to change batch recall status.',
      });
    }
    const batchFilter = { _id: req.params.id, company: companyId };
    const existing = await StockBatch.findOne(batchFilter);
    if (!existing) return res.status(404).json({ success: false, message: 'Batch not found' });
    const notes = [
      String(existing.notes || '').trim(),
      `Recall status set to ${recallStatus} by ${actorId}: ${reason}`,
    ].filter(Boolean).join('\n').slice(-2000);
    const batch = await StockBatch.findOneAndUpdate(
      batchFilter,
      { $set: {
        recallStatus,
        notes,
        ...(recallStatus === 'recalled' ? { isQuarantined: true, quarantineReason: 'recall' } : {}),
      } },
      { new: true },
    ).populate('product', 'name sku customFields');
    if (!batch) return res.status(404).json({ success: false, message: 'Batch not found' });
    return res.status(200).json({ success: true, data: batch });
  } catch (error) {
    return next(error);
  }
};

exports.getStockBatchGenealogy = async (req, res, next) => {
  try {
    const queryLimit = Math.max(1, Math.min(500, getReadContext().maxRows));
    const requestedPage = parseBoundedPage(req.query || {}, {
      defaultPage: 1,
      defaultLimit: Math.min(100, queryLimit),
      maxLimit: queryLimit,
    });
    if (!Number.isSafeInteger(requestedPage.skip)) {
      throw new QuerySafetyError('page is outside the supported range', 'QUERY_PARAMETER_INVALID', 400);
    }
    const companyId = req.user.company._id;
    const batch = await StockBatch.findOne({ _id: req.params.id, company: companyId })
      .populate('product', 'name sku trackingType customFields')
      .populate('warehouse', 'name code')
      .populate('grn', 'referenceNo receivedDate')
      .lean();
    if (!batch) return res.status(404).json({ success: false, message: 'Batch not found' });
    const movements = await StockMovement.find({
      company: companyId,
      product: batch.product?._id || batch.product,
      warehouse: batch.warehouse?._id || batch.warehouse,
    }).sort({ createdAt: 1 }).select('type quantity balanceAfter referenceNumber description batchNumber referenceDocument referenceModel referenceType movementDate createdAt').lean();
    const allocationClient = dbClient().invoiceLineBatchAllocation;
    const totalAllocations = await allocationClient.count({
      where: { companyId: String(companyId), stockBatchId: String(batch._id) },
    });
    const totalPages = Math.max(1, Math.ceil(totalAllocations / requestedPage.limit));
    const page = Math.min(requestedPage.page, totalPages);
    const batchAllocations = await allocationClient.findMany({
      where: { companyId: String(companyId), stockBatchId: String(batch._id) },
      include: {
        invoice: {
          select: {
            id: true,
            referenceNo: true,
            invoiceDate: true,
            status: true,
            customerName: true,
            client: { select: { id: true, name: true, phoneNormalized: true, contact: true } },
          },
        },
        invoiceLine: { select: { id: true, productName: true, qty: true, unit: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * requestedPage.limit,
      take: requestedPage.limit,
    });
    const openingAndMovements = movements.filter((movement) =>
      String(movement.batchNumber || '').toUpperCase().includes(String(batch.batchNo || '').toUpperCase()));
    const invoiceSales = openingAndMovements.filter((movement) => (
        String(movement.referenceModel || '').toLowerCase() === 'invoice'
        && String(movement.referenceType || '').toLowerCase() === 'invoice'
        && movement.referenceDocument
      ));
    const candidateInvoiceIds = [...new Set(invoiceSales.map((movement) => String(movement.referenceDocument)))];
    const linkedInvoiceIds = new Set();
    for (let offset = 0; offset < candidateInvoiceIds.length; offset += queryLimit) {
      const invoiceIds = candidateInvoiceIds.slice(offset, offset + queryLimit);
      const linkedAllocations = await allocationClient.findMany({
        where: {
          companyId: String(companyId),
          stockBatchId: String(batch._id),
          invoiceId: { in: invoiceIds },
        },
        select: { invoiceId: true },
        take: invoiceIds.length,
      });
      linkedAllocations.forEach((allocation) => linkedInvoiceIds.add(String(allocation.invoiceId)));
    }
    const unlinkedInvoiceSales = invoiceSales
      .filter((movement) => !linkedInvoiceIds.has(String(movement.referenceDocument)))
      .map((movement) => ({
        invoiceId: String(movement.referenceDocument),
        invoiceNumber: movement.referenceNumber || null,
        movementDate: movement.movementDate || movement.createdAt,
        batchNumberText: movement.batchNumber,
      }));
    return res.status(200).json({
      success: true,
      data: {
        batch,
        genealogy: {
          receipt: batch.grn || null,
          openingAndMovements,
          unlinkedInvoiceSales,
          soldToCustomers: batchAllocations.map((allocation) => ({
            invoiceId: allocation.invoice.id,
            invoiceNumber: allocation.invoice.referenceNo,
            invoiceDate: allocation.invoice.invoiceDate,
            invoiceStatus: allocation.invoice.status,
            customerName: allocation.invoice.client?.name || allocation.invoice.customerName || 'Walk-in customer',
            customerPhone: allocation.invoice.client?.phoneNormalized
              || allocation.invoice.client?.contact?.phone
              || allocation.invoice.client?.contact?.mobile
              || null,
            productName: allocation.invoiceLine.productName,
            invoiceLineQuantity: String(allocation.invoiceLine.qty),
            batchQuantity: String(allocation.quantity),
            batchNo: allocation.batchNoSnapshot,
          })),
          soldToCustomersPagination: {
            page,
            limit: requestedPage.limit,
            total: totalAllocations,
            totalPages,
          },
          salesTraceSource: 'invoice_line_batch_allocations',
        },
      },
    });
  } catch (error) {
    return next(error);
  }
};
