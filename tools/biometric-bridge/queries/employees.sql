-- OnTime employee list -> ERP. Column aliases must stay exactly as written.
-- FILL_ME: table and column names are filled in from ontime-schema.txt.
SELECT
  e.FILL_ME            AS sourceEmployeeId,     -- int, OnTime's internal employee id (required)
  e.FILL_ME            AS employeeCode,         -- the code HR knows (required)
  e.FILL_ME            AS firstName,            -- (required)
  NULL                 AS lastName,
  e.FILL_ME            AS sourceCompanyId,      -- int
  e.FILL_ME            AS departmentId,         -- int
  NULL                 AS designationId,
  NULL                 AS branchId,
  NULL                 AS categoryId,
  NULL                 AS shiftId,
  e.FILL_ME            AS joiningDate,          -- date
  e.FILL_ME            AS leavingDate,          -- date or NULL
  CAST(1 AS bit)       AS isActive,
  CAST(0 AS bit)       AS isDeleted
FROM FILL_ME e
