const InventoryBatch = require('../models/InventoryBatch');
const StockMovement = require('../models/StockMovement');
const Product = require('../models/Product');
const Warehouse = require('../models/Warehouse');
const StockBatch = require('../models/StockBatch');
const StockSerialNumber = require('../models/StockSerialNumber');
const StockLevel = require('../models/StockLevel');
const inventoryService = require('../services/inventoryService');
const { runInTransaction } = require('../services/transactionService');
const { isExpiredOn, isValidExpiryDate } = require('../services/pharmacyBatchSafetyService');

// @desc    Get all inventory batches
// @route   GET /api/stock/batches
// @access  Private
exports.getInventoryBatches = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const { 
      page = 1, 
      limit = 20, 
      productId, 
      warehouseId, 
      status, 
      search,
      expiring,
      lowStock 
    } = req.query;

    const query = { company: companyId };

    // Only add to query if parameter is provided and not 'undefined' or empty string
    if (productId && productId !== 'undefined' && productId !== '') query.product = productId;
    if (warehouseId && warehouseId !== 'undefined' && warehouseId !== '') query.warehouse = warehouseId;
    if (status && status !== 'undefined' && status !== '') query.status = status;
    
    if (expiring === 'true') {
      const thirtyDaysFromNow = new Date();
      thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30);
      query.expiryDate = { $lte: thirtyDaysFromNow, $gte: new Date() };
    }

    if (lowStock === 'true') {
      query.availableQuantity = { $gt: 0, $lte: 10 };
    }

    // Search by product name or batch/lot number
    if (search) {
      const products = await Product.find({
        company: companyId,
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { sku: { $regex: search, $options: 'i' } }
        ]
      }).select('_id');

      const productIds = products.map(p => p._id);
      
      query.$or = [
        { product: { $in: productIds } },
        { batchNumber: { $regex: search, $options: 'i' } },
        { lotNumber: { $regex: search, $options: 'i' } }
      ];
    }

    const total = await InventoryBatch.countDocuments(query);
    const batches = await InventoryBatch.find(query)
      .populate('product', 'name sku unit')
      .populate('warehouse', 'name code')
      .populate('supplier', 'name code')
      .sort({ expiryDate: 1, createdAt: -1 })
      .limit(limit * 1)
      .skip((page - 1) * limit);

    res.json({
      success: true,
      count: batches.length,
      total,
      pages: Math.ceil(total / limit),
      currentPage: page,
      data: batches
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get single inventory batch
// @route   GET /api/stock/batches/:id
// @access  Private
exports.getInventoryBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const batch = await InventoryBatch.findOne({ _id: req.params.id, company: companyId })
      .populate('product', 'name sku unit currentStock averageCost')
      .populate('warehouse', 'name code')
      .populate('supplier', 'name code contact')
      .populate('stockMovement');

    if (!batch) {
      return res.status(404).json({
        success: false,
        message: 'Inventory batch not found'
      });
    }

    res.json({
      success: true,
      data: batch
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create inventory batch (receive stock)
// @route   POST /api/stock/batches
// @access  Private (admin, stock_manager)
exports.createInventoryBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const {
      product: productId,
      warehouse: warehouseId,
      quantity,
      batchNumber,
      lotNumber,
      expiryDate,
      unitCost,
      supplier: supplierId,
      manufacturingDate,
      serialNumbers: serialNumbersInput,
      referenceNumber,
      notes
    } = req.body;
    const qty = Number(quantity);
    const cost = Number(unitCost || 0);
    const normalizedBatchNumber = String(batchNumber || '').trim().toUpperCase() || null;
    const normalizedLotNumber = String(lotNumber || '').trim().toUpperCase() || null;
    const serialNumbers = (Array.isArray(serialNumbersInput) ? serialNumbersInput : String(serialNumbersInput || '').split(/[\s,;]+/))
      .map((value) => String(value).trim().toUpperCase())
      .filter(Boolean);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(cost) || cost < 0) {
      return res.status(400).json({ success: false, message: 'Quantity must be positive and unit cost must be non-negative.' });
    }

    const result = await runInTransaction(async (trx) => {
      const opts = trx ? { session: trx } : {};
      const productQuery = Product.findOne({ _id: productId, company: companyId });
      const warehouseQuery = Warehouse.findOne({ _id: warehouseId, company: companyId });
      const [product, warehouse] = await Promise.all([
        trx ? productQuery.session(trx) : productQuery,
        trx ? warehouseQuery.session(trx) : warehouseQuery,
      ]);
      if (!product || !warehouse) {
        throw Object.assign(new Error(!product ? 'Product not found' : 'Warehouse not found'), { status: 404 });
      }

      const pharmacyMedicine = Boolean(product.customFields?.pharmacy);
      const batchTracked = product.trackingType === 'batch' || product.trackBatch;
      const serialTracked = product.trackingType === 'serial' || product.trackSerialNumbers;
      if (pharmacyMedicine && !batchTracked) {
        throw Object.assign(new Error('Pharmacy medicines must use batch tracking before receiving stock.'), {
          status: 409, code: 'PHARMACY_BATCH_TRACKING_REQUIRED',
        });
      }
      if (batchTracked && !normalizedBatchNumber) {
        throw Object.assign(new Error('A batch number is required for this batch-tracked product.'), {
          status: 422, code: pharmacyMedicine ? 'PHARMACY_BATCH_NUMBER_REQUIRED' : 'STOCK_BATCH_REQUIRED',
        });
      }
      if (pharmacyMedicine && !isValidExpiryDate(expiryDate)) {
        throw Object.assign(new Error('A valid expiry date is required for Pharmacy stock.'), {
          status: 422, code: 'PHARMACY_BATCH_EXPIRY_REQUIRED',
        });
      }
      if (pharmacyMedicine && isExpiredOn(expiryDate)) {
        throw Object.assign(new Error('Expired Pharmacy stock cannot be received into saleable inventory.'), {
          status: 422, code: 'PHARMACY_BATCH_ALREADY_EXPIRED',
        });
      }
      const parsedExpiry = expiryDate ? new Date(expiryDate) : null;
      const parsedManufacturing = manufacturingDate ? new Date(manufacturingDate) : null;
      if ((expiryDate && (!parsedExpiry || !Number.isFinite(parsedExpiry.getTime())))
        || (manufacturingDate && (!parsedManufacturing || !Number.isFinite(parsedManufacturing.getTime())))) {
        throw Object.assign(new Error('Batch dates must be valid calendar dates.'), { status: 422, code: 'BATCH_DATE_INVALID' });
      }
      if (parsedExpiry && parsedManufacturing && parsedExpiry <= parsedManufacturing) {
        throw Object.assign(new Error('Expiry date must be after manufacture date.'), { status: 422, code: 'BATCH_EXPIRY_INVALID' });
      }
      if (serialTracked && (!Number.isInteger(qty) || serialNumbers.length !== qty || new Set(serialNumbers).size !== qty)) {
        throw Object.assign(new Error('Provide one unique serial number for each received unit.'), { status: 422, code: 'STOCK_SERIALS_REQUIRED' });
      }
      if (!serialTracked && serialNumbers.length) {
        throw Object.assign(new Error('Serial numbers can only be received for serial-tracked products.'), { status: 422, code: 'STOCK_SERIALS_NOT_ALLOWED' });
      }

      const identityPresent = true;
      const existingInventoryBatch = identityPresent
        ? await InventoryBatch.findOne({
          company: companyId,
          product: productId,
          warehouse: warehouseId,
          batchNumber: normalizedBatchNumber,
          lotNumber: normalizedLotNumber,
          status: { $nin: ['exhausted'] },
        }).session(trx || null)
        : null;
      let stockBatch = batchTracked
        ? await StockBatch.findOne({
          company: companyId,
          product: productId,
          warehouse: warehouseId,
          batchNo: normalizedBatchNumber,
        }).session(trx || null)
        : null;

      if (batchTracked && existingInventoryBatch && parsedExpiry && isValidExpiryDate(existingInventoryBatch.expiryDate)
        && new Date(existingInventoryBatch.expiryDate).toISOString().slice(0, 10) !== parsedExpiry.toISOString().slice(0, 10)) {
        throw Object.assign(new Error('This Pharmacy batch already has a different or unknown expiry date.'), {
          status: 409, code: pharmacyMedicine ? 'PHARMACY_BATCH_EXPIRY_MISMATCH' : 'STOCK_BATCH_IDENTITY_MISMATCH',
        });
      }
      if (pharmacyMedicine && existingInventoryBatch && !isValidExpiryDate(existingInventoryBatch.expiryDate)) {
        throw Object.assign(new Error('This Pharmacy batch has no recorded expiry date. Reconcile its history before receiving more stock.'), {
          status: 409, code: 'PHARMACY_BATCH_EXPIRY_MISMATCH',
        });
      }
      if (stockBatch && (String(stockBatch.lotNumber || '') !== String(normalizedLotNumber || '')
        || (parsedExpiry && stockBatch.expiryDate
          && stockBatch.expiryDate.toISOString().slice(0, 10) !== parsedExpiry.toISOString().slice(0, 10)))) {
        throw Object.assign(new Error('This batch number is already recorded with a different lot or expiry date.'), {
          status: 409, code: pharmacyMedicine ? 'PHARMACY_BATCH_EXPIRY_MISMATCH' : 'STOCK_BATCH_IDENTITY_MISMATCH',
        });
      }
      if (pharmacyMedicine && stockBatch && !isValidExpiryDate(stockBatch.expiryDate)) {
        throw Object.assign(new Error('This Pharmacy batch has no recorded expiry date. Reconcile its history before receiving more stock.'), {
          status: 409, code: 'PHARMACY_BATCH_EXPIRY_MISMATCH',
        });
      }
      if (existingInventoryBatch && stockBatch
        && Number(existingInventoryBatch.quantity || 0) !== Number(stockBatch.qtyOnHand || 0)) {
        throw Object.assign(new Error('The inventory and POS batch ledgers disagree. Reconcile them before receiving more stock.'), {
          status: 409, code: 'STOCK_BATCH_LEDGER_MISMATCH',
        });
      }

      const priorBatchQty = Number(existingInventoryBatch?.quantity ?? stockBatch?.qtyOnHand ?? 0);
      const priorAvailableQty = Number(existingInventoryBatch?.availableQuantity
        ?? Math.max(0, priorBatchQty - Number(stockBatch?.reservedQuantity || 0)));
      let inventoryBatch = existingInventoryBatch;
      if (inventoryBatch) {
        inventoryBatch.quantity = priorBatchQty + qty;
        inventoryBatch.availableQuantity = priorAvailableQty + qty;
        inventoryBatch.unitCost = inventoryBatch.quantity > 0
          ? ((priorBatchQty * Number(inventoryBatch.unitCost || 0)) + qty * cost) / inventoryBatch.quantity
          : cost;
        inventoryBatch.totalCost = inventoryBatch.quantity * inventoryBatch.unitCost;
        if (parsedExpiry) inventoryBatch.expiryDate = parsedExpiry;
        if (parsedManufacturing) inventoryBatch.manufacturingDate = parsedManufacturing;
        if (supplierId) inventoryBatch.supplier = supplierId;
        inventoryBatch.status = inventoryBatch.quantity <= 0
          ? 'exhausted'
          : inventoryBatch.availableQuantity < inventoryBatch.quantity ? 'partially_used' : 'active';
        await inventoryBatch.save(opts);
      } else if (identityPresent) {
        inventoryBatch = new InventoryBatch({
          company: companyId,
          product: productId,
          warehouse: warehouseId,
          quantity: priorBatchQty + qty,
          availableQuantity: priorAvailableQty + qty,
          batchNumber: normalizedBatchNumber,
          lotNumber: normalizedLotNumber,
          expiryDate: parsedExpiry,
          manufacturingDate: parsedManufacturing,
          unitCost: cost,
          totalCost: (priorBatchQty + qty) * cost,
          supplier: supplierId,
          status: 'active',
          receivedDate: new Date(),
          createdBy: req.user.id,
          notes,
        });
        await inventoryBatch.save(opts);
      }

      if (batchTracked) {
        if (!stockBatch) {
          stockBatch = new StockBatch({
            company: companyId,
            product: productId,
            warehouse: warehouseId,
            batchNo: normalizedBatchNumber,
            lotNumber: normalizedLotNumber,
            qtyReceived: priorBatchQty + qty,
            qtyOnHand: priorBatchQty + qty,
            reservedQuantity: 0,
            unitCost: inventoryBatch?.unitCost || cost,
            manufactureDate: parsedManufacturing,
            expiryDate: parsedExpiry,
            notes,
          });
          await stockBatch.save(opts);
        } else {
          stockBatch.qtyReceived = Number(stockBatch.qtyReceived || 0) + qty;
          stockBatch.qtyOnHand = Number(stockBatch.qtyOnHand || 0) + qty;
          stockBatch.unitCost = stockBatch.qtyOnHand > 0
            ? ((priorBatchQty * Number(stockBatch.unitCost || 0)) + qty * cost) / stockBatch.qtyOnHand
            : cost;
          if (parsedManufacturing) stockBatch.manufactureDate = parsedManufacturing;
          if (parsedExpiry) stockBatch.expiryDate = parsedExpiry;
          await stockBatch.save(opts);
        }
      }

      if (serialTracked) {
        const existingSerials = await StockSerialNumber.find({
          company: companyId, product: productId, serialNo: { $in: serialNumbers },
        }).session(trx || null).lean();
        if (existingSerials.length) {
          throw Object.assign(new Error('One or more serial numbers already exist for this product.'), {
            status: 409, code: 'STOCK_SERIAL_DUPLICATE',
          });
        }
      }

      const previousStock = Number(product.currentStock || 0);
      const newStock = previousStock + qty;
      const previousAverage = Number(product.averageCost || 0);
      product.currentStock = newStock;
      product.averageCost = newStock > 0 ? ((previousStock * previousAverage) + qty * cost) / newStock : cost;
      product.lastSupplyDate = new Date();
      if (supplierId) product.supplier = supplierId;
      await product.save(opts);

      const movementReference = String(referenceNumber || `INVBATCH-${Date.now()}`).trim();
      const movement = await StockMovement.create({
        company: companyId,
        product: productId,
        type: 'in',
        reason: 'purchase',
        quantity: qty,
        previousStock,
        newStock,
        unitCost: cost,
        totalCost: qty * cost,
        supplier: supplierId,
        warehouse: warehouseId,
        batchNumber: normalizedBatchNumber,
        lotNumber: normalizedLotNumber,
        expiryDate: parsedExpiry,
        serialNumbers: serialTracked ? serialNumbers : [],
        referenceType: 'purchase',
        referenceNumber: movementReference,
        notes: notes || `Inventory batch ${normalizedBatchNumber || normalizedLotNumber || movementReference}`,
        performedBy: req.user.id,
        movementDate: new Date(),
      }, opts);

      if (serialTracked) {
        await StockSerialNumber.create(serialNumbers.map((serialNo) => ({
          company: companyId,
          product: productId,
          warehouse: warehouseId,
          serialNo,
          batch: stockBatch?._id || null,
          unitCost: cost,
          status: 'in_stock',
          notes: `Received via stock movement ${movement._id}`,
        })), opts);
      }

      await StockLevel.recalculateWAC(companyId, productId, warehouseId, qty, cost);
      await inventoryService.createLayer(companyId, productId, qty, cost, {
        sourceType: 'purchase', sourceId: movement._id,
      }, { session: trx || null, userId: req.user.id, warehouse: warehouseId });
      return { inventoryBatch, movement, warehouse };
    });

    if (result.inventoryBatch) {
      await result.inventoryBatch.populate([
        { path: 'product', select: 'name sku' },
        { path: 'warehouse', select: 'name code' },
      ]);
    }
    res.status(201).json({
      success: true,
      message: 'Inventory batch received successfully',
      data: result.inventoryBatch || result.movement,
      movement: result.movement,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update inventory batch
// @route   PUT /api/stock/batches/:id
// @access  Private (admin, stock_manager)
exports.updateInventoryBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;

    let batch = await InventoryBatch.findOne({ _id: req.params.id, company: companyId });

    if (!batch) {
      return res.status(404).json({
        success: false,
        message: 'Inventory batch not found'
      });
    }

    const product = await Product.findOne({ _id: batch.product, company: companyId }).select('customFields trackingType').lean();
    if (product?.customFields?.pharmacy) {
      const nextExpiryDate = Object.prototype.hasOwnProperty.call(req.body, 'expiryDate') ? req.body.expiryDate : batch.expiryDate;
      if (String(product.trackingType || '').toLowerCase() !== 'batch' || !isValidExpiryDate(nextExpiryDate)) {
        return res.status(422).json({ success: false, code: 'PHARMACY_BATCH_EXPIRY_REQUIRED', message: 'A Pharmacy batch must retain batch tracking and a valid expiry date.' });
      }
    }

    // Prevent changing quantity through update (use consume/receive methods)
    const allowedFields = ['batchNumber', 'lotNumber', 'expiryDate', 'manufacturingDate', 'notes', 'status'];
    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        batch[field] = req.body[field];
      }
    });

    await batch.save();

    res.json({
      success: true,
      data: batch
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Consume from inventory batch
// @route   POST /api/stock/batches/:id/consume
// @access  Private
exports.consumeFromBatch = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const { quantity, notes, referenceType, referenceNumber } = req.body;

    const batch = await InventoryBatch.findOne({ _id: req.params.id, company: companyId });

    if (!batch) {
      return res.status(404).json({
        success: false,
        message: 'Inventory batch not found'
      });
    }

    if (batch.availableQuantity < quantity) {
      return res.status(400).json({
        success: false,
        message: 'Insufficient quantity in batch',
        available: batch.availableQuantity,
        requested: quantity
      });
    }

    const product = await Product.findOne({ _id: batch.product, company: companyId });

    // Update batch
    batch.availableQuantity -= quantity;
    batch.updateStatus();
    await batch.save();

    // Update product stock
    if (product) {
      product.currentStock -= quantity;
      await product.save();
    }

    // Create stock movement
    await StockMovement.create({
      company: companyId,
      product: batch.product,
      type: 'out',
      reason: referenceType === 'sale' ? 'sale' : 'transfer',
      quantity,
      previousStock: (product?.currentStock || 0) + quantity,
      newStock: product?.currentStock || 0,
      unitCost: batch.unitCost,
      totalCost: quantity * batch.unitCost,
      batchNumber: batch.batchNumber,
      lotNumber: batch.lotNumber,
      expiryDate: batch.expiryDate,
      referenceType,
      referenceNumber,
      notes,
      performedBy: req.user.id,
      movementDate: new Date()
    });

    res.json({
      success: true,
      message: 'Stock consumed successfully',
      data: batch
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get expiring batches
// @route   GET /api/stock/batches/expiring
// @access  Private
exports.getExpiringBatches = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const { days = 30 } = req.query;

    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + parseInt(days));

    const batches = await InventoryBatch.find({
      company: companyId,
      expiryDate: { $gte: new Date(), $lte: futureDate },
      status: { $nin: ['exhausted'] },
      availableQuantity: { $gt: 0 }
    })
      .populate('product', 'name sku unit')
      .populate('warehouse', 'name code')
      .sort({ expiryDate: 1 });

    res.json({
      success: true,
      count: batches.length,
      data: batches
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get batch history for product
// @route   GET /api/stock/batches/product/:productId
// @access  Private
exports.getProductBatches = async (req, res, next) => {
  try {
    const companyId = req.user.company._id;
    const { productId } = req.params;
    const { warehouseId } = req.query;

    const query = {
      company: companyId,
      product: productId,
      status: { $nin: ['exhausted'] },
      availableQuantity: { $gt: 0 }
    };

    if (warehouseId) {
      query.warehouse = warehouseId;
    }

    const batches = await InventoryBatch.find(query)
      .populate('warehouse', 'name code')
      .populate('supplier', 'name code')
      .sort({ expiryDate: 1, receivedDate: -1 });

    res.json({
      success: true,
      count: batches.length,
      data: batches
    });
  } catch (error) {
    next(error);
  }
};
