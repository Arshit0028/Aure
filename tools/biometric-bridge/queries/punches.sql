-- Raw punches (ONtime_Att.dbo.Tran_DeviceAttRec) -> ERP, 500 at a time, oldest first.
-- @afterId = the last sno_id already sent. Must stay: TOP 500, sno_id > @afterId, ORDER BY sno_id.
SELECT TOP 500
  p.sno_id                                          AS sourceRecordId,
  p.Emp_id                                          AS sourceEmployeeId,
  p.comp_id                                         AS sourceCompanyId,
  p.Att_PunchRecDate                                AS punchTime,
  p.Att_PunchDownDate                               AS downloadedAt,
  p.Punch_RawDate                                   AS rawPunchTime,
  COALESCE(NULLIF(LTRIM(RTRIM(p.Dev_Id)), ''), '0') AS deviceId,
  NULLIF(LTRIM(RTRIM(p.Dev_Direction)), '')         AS punchDirection,
  p.Dev_Location                                    AS locationId,
  NULLIF(LTRIM(RTRIM(p.Dev_Verify)), '')            AS verificationMethod,
  p.shift_id                                        AS shiftId,
  NULLIF(LTRIM(RTRIM(p.att_status)), '')            AS attendanceStatus
FROM dbo.Tran_DeviceAttRec p
WHERE p.sno_id > @afterId
ORDER BY p.sno_id
