-- OnTime employee list (ONtime_Att.dbo.employees) -> ERP. Column aliases must stay exactly as written.
-- Everyone is sent, including people who have left (leavingDate / isActive tell the ERP).
SELECT
  e.employee_id                                                         AS sourceEmployeeId,
  COALESCE(NULLIF(LTRIM(RTRIM(e.employee_code)), ''), CAST(e.employee_id AS nvarchar(20)))  AS employeeCode,
  COALESCE(NULLIF(LTRIM(RTRIM(e.employee_fname)), ''), e.employee_code, CAST(e.employee_id AS nvarchar(20))) AS firstName,
  NULLIF(LTRIM(RTRIM(e.employee_lname)), '')                            AS lastName,
  e.comp_id                                                             AS sourceCompanyId,
  e.department_id                                                       AS departmentId,
  e.designation_id                                                      AS designationId,
  e.branch_id                                                           AS branchId,
  e.category_id                                                         AS categoryId,
  e.shift_id                                                            AS shiftId,
  -- OnTime fills an empty date with 1900-01-01; that means "none", not "left in 1900".
  CASE WHEN e.join_date < '19010101' THEN NULL ELSE e.join_date END     AS joiningDate,
  CASE WHEN e.left_date < '19010101' THEN NULL ELSE e.left_date END     AS leavingDate,
  CAST(ISNULL(e.is_active, 1) AS bit)                                   AS isActive,
  CAST(ISNULL(e.deleted, 0) AS bit)                                     AS isDeleted
FROM dbo.employees e
ORDER BY e.employee_id
