-- OnTime's processed days (FinalDay_Attendance) -> ERP, from @fromDate up to (not including) @toDate.
-- FILL_ME: column names are filled in from ontime-schema.txt.
SELECT
  d.FILL_ME            AS attendancePeriod,     -- the day (required)
  d.FILL_ME            AS sourceEmployeeId,     -- int (required)
  d.FILL_ME            AS sourceCompanyId,      -- int (required)
  d.FILL_ME            AS inTime,
  d.FILL_ME            AS outTime,
  d.FILL_ME            AS workingMinutes,
  d.FILL_ME            AS deviceId,             -- (required)
  NULL                 AS shiftId,
  NULL                 AS breakMinutes,
  NULL                 AS overtimeMinutes,
  NULL                 AS lateMinutes,
  NULL                 AS earlyDepartureMinutes,
  d.FILL_ME            AS dayStatus,
  NULL                 AS workStatus,
  d.FILL_ME            AS firstHalfStatus,
  d.FILL_ME            AS secondHalfStatus
FROM FinalDay_Attendance d
WHERE d.FILL_ME >= @fromDate AND d.FILL_ME < @toDate
