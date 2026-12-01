const mockPrisma = {
  posPrintJob: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
  },
  restaurantKitchenTicket: {
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  posPrintPrinter: {
    findMany: jest.fn(),
  },
};

jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../services/posAuditService', () => ({
  requestIp: jest.fn(() => '127.0.0.1'),
  writePosAuditLog: jest.fn().mockResolvedValue(undefined),
}));

const controller = require('../controllers/posPrintJobController');

function response() {
  const res = {
    status: jest.fn(),
    json: jest.fn(),
  };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

describe('Restaurant ticket printer failover', () => {
  beforeEach(() => jest.clearAllMocks());

  test('requeues a terminal Grill ticket failure only on a ready Grill printer for the same register', async () => {
    const companyId = 'a'.repeat(24);
    const registerId = 'b'.repeat(24);
    const failedPrinterId = 'c'.repeat(24);
    const failoverPrinterId = 'd'.repeat(24);
    const job = {
      id: 'e'.repeat(24),
      companyId,
      registerId,
      printerId: failedPrinterId,
      jobType: 'restaurant-ticket',
      status: 'leased',
      attemptCount: 12,
      maxAttempts: 12,
      expiresAt: new Date(Date.now() + 60_000),
      idempotencyKey: 'restaurant-ticket-key',
      payloadJson: { title: 'GRILL TICKET', lines: [{ name: 'Steak', quantity: 1 }] },
    };
    mockPrisma.posPrintJob.findFirst
      .mockResolvedValueOnce(job)
      .mockResolvedValueOnce(null);
    mockPrisma.posPrintJob.findMany.mockResolvedValue([{ printerId: failedPrinterId }]);
    mockPrisma.posPrintJob.update.mockResolvedValue({ ...job, status: 'failed' });
    mockPrisma.posPrintJob.create.mockImplementation(async ({ data }) => data);
    mockPrisma.restaurantKitchenTicket.findFirst.mockResolvedValue({
      id: 'f'.repeat(24),
      station: 'grill',
    });
    mockPrisma.posPrintPrinter.findMany.mockResolvedValue([{
      id: failoverPrinterId,
      agentId: '1'.repeat(24),
      name: 'Grill backup',
    }]);
    mockPrisma.restaurantKitchenTicket.updateMany.mockResolvedValue({ count: 1 });
    const req = {
      printAgent: { id: '2'.repeat(24), companyId, registerId },
      params: { jobId: job.id },
      body: { leaseToken: 'valid-lease', error: 'Printer offline' },
    };
    const res = response();

    await controller.fail(req, res, jest.fn());

    expect(mockPrisma.posPrintPrinter.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        companyId,
        role: 'grill',
        status: 'ready',
        id: { notIn: [failedPrinterId] },
        agent: { status: 'active', revokedAt: null, registerId },
      }),
    }));
    expect(mockPrisma.posPrintJob.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        companyId,
        registerId,
        printerId: failoverPrinterId,
        jobType: 'restaurant-ticket',
        status: 'queued',
        payloadJson: job.payloadJson,
      }),
    }));
    expect(mockPrisma.restaurantKitchenTicket.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'f'.repeat(24), printJobId: job.id }),
      data: expect.objectContaining({
        fallbackPrinterId: failoverPrinterId,
        fallbackAttempted: true,
        lastError: expect.stringContaining('Grill backup'),
      }),
    }));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ failoverJobId: expect.any(String) }),
    }));
  });

  test('acknowledges a restaurant print without referencing failure-only values', async () => {
    const job = {
      id: 'a'.repeat(24),
      companyId: 'b'.repeat(24),
      agentId: 'c'.repeat(24),
      printerId: 'd'.repeat(24),
      jobType: 'restaurant-ticket',
      status: 'leased',
      leaseTokenHash: require('crypto').createHash('sha256').update('lease').digest('hex'),
      transmittedAt: null,
      confirmedAt: null,
    };
    mockPrisma.posPrintJob.findFirst.mockResolvedValue(job);
    mockPrisma.posPrintJob.update.mockImplementation(async ({ data }) => ({ ...job, ...data }));
    mockPrisma.restaurantKitchenTicket.updateMany.mockResolvedValue({ count: 1 });
    const req = {
      printAgent: { id: job.agentId, companyId: job.companyId, registerId: 'e'.repeat(24) },
      params: { jobId: job.id },
      body: { outcome: 'transmitted', leaseToken: 'lease' },
    };
    const res = response();

    await controller.acknowledge(req, res, jest.fn());

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { id: job.id, status: 'transmitted' },
    });
  });
});
