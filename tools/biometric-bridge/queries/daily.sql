-- OnTime's processed days (ONtime_Att.dbo.FinalDay_Attendance) -> ERP,
-- from @fromDate up to (not including) @toDate. Att_month holds the day.
SELECT
  d.Att_month                                       AS attendancePeriod,
  d.Emp_id                                          AS sourceEmployeeId,
  d.comp_id                                         AS sourceCompanyId,
  d.In_Time                                         AS inTime,
  d.Out_Time                                        AS outTime,
  d.Tot_Min                                         AS workingMinutes,
  COALESCE(NULLIF(LTRIM(RTRIM(d.Dev_Id)), ''), '0') AS deviceId,
  d.shift_id                                        AS shiftId,
  d.break_minute                                    AS breakMinutes,
  d.ot_minute                                       AS overtimeMinutes,
  d.shift_late_minute                               AS lateMinutes,
  d.early_dep_minute                                AS earlyDepartureMinutes,
  NULLIF(LTRIM(RTRIM(d.day_status)), '')            AS dayStatus,
  d.work_status                                     AS workStatus,
  d.I_Half                                          AS firstHalfStatus,
  d.II_Half                                         AS secondHalfStatus
FROM dbo.FinalDay_Attendance d
WHERE d.Att_month >= @fromDate AND d.Att_month < @toDate
ORDER BY d.Att_month, d.Emp_id
