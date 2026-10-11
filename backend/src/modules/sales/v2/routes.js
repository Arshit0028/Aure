import express from "express";

const router = express.Router();

const normalizeCheckSalesPayload = (payload = {}) => {
  const { saleId, orderId, customerId, date, status } = payload;

  return {
    saleId: saleId ?? orderId ?? null,
    customerId: customerId ?? null,
    date: date ?? null,
    status: status ?? "all",
  };
};

const buildSalesResponse = (sales = []) => {
  if (!Array.isArray(sales)) {
    return [];
  }

  return sales.map((sale) => ({
    id: sale.id ?? sale.saleId ?? null,
    customerId: sale.customerId ?? null,
    amount: sale.amount ?? 0,
    status: sale.status ?? "pending",
    createdAt: sale.createdAt ?? new Date().toISOString(),
  }));
};

router.get("/check", async (req, res, next) => {
  try {
    const { saleId, customerId, date, status } = req.query;
    const filters = normalizeCheckSalesPayload({
      saleId,
      customerId,
      date,
      status,
    });

    // Replace this section with the actual sales lookup logic from your service layer.
    const mockSales = [
      {
        id: filters.saleId ?? "S-1001",
        customerId: filters.customerId ?? "C-001",
        amount: 1200,
        status: "paid",
        createdAt: filters.date ?? "2025-01-15T10:00:00.000Z",
      },
    ];

    const results = buildSalesResponse(
      filters.saleId || filters.customerId || filters.status !== "all"
        ? mockSales.filter((sale) => {
            if (filters.saleId && String(sale.id) !== String(filters.saleId)) {
              return false;
            }
            if (
              filters.customerId &&
              String(sale.customerId) !== String(filters.customerId)
            ) {
              return false;
            }
            if (filters.status !== "all" && sale.status !== filters.status) {
              return false;
            }
            return true;
          })
        : mockSales,
    );

    return res.status(200).json({
      success: true,
      message: "Sales check completed successfully.",
      filters,
      data: results,
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/check", async (req, res, next) => {
  try {
    const payload = normalizeCheckSalesPayload(req.body || {});

    if (!payload.saleId && !payload.customerId) {
      return res.status(400).json({
        success: false,
        message: "saleId or customerId is required.",
      });
    }

    const mockSales = [
      {
        id: payload.saleId ?? "S-2002",
        customerId: payload.customerId ?? "C-002",
        amount: 4500,
        status: "completed",
        createdAt: payload.date ?? "2025-02-20T12:30:00.000Z",
      },
    ];

    const results = buildSalesResponse(
      mockSales.filter((sale) => {
        if (payload.saleId && String(sale.id) !== String(payload.saleId)) {
          return false;
        }
        if (
          payload.customerId &&
          String(sale.customerId) !== String(payload.customerId)
        ) {
          return false;
        }
        if (payload.status !== "all" && sale.status !== payload.status) {
          return false;
        }
        return true;
      }),
    );

    return res.status(200).json({
      success: true,
      message: "Sales check completed successfully.",
      data: results,
    });
  } catch (error) {
    return next(error);
  }
});

router.get("/check/:saleId", async (req, res, next) => {
  try {
    const { saleId } = req.params;

    const sale = {
      id: saleId,
      customerId: "C-101",
      amount: 850,
      status: "paid",
      createdAt: new Date().toISOString(),
    };

    return res.status(200).json({
      success: true,
      message: "Sale record found.",
      data: buildSalesResponse([sale]),
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
