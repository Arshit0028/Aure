-- Raw punches -> ERP, 500 at a time, oldest first. @afterId = last record already sent.
-- Must stay: TOP 500, WHERE <record id> > @afterId, ORDER BY <record id>.
-- FILL_ME: table and column names are filled in from ontime-schema.txt.
SELECT TOP 500
  p.FILL_ME            AS sourceRecordId,       -- bigint identity of the punch row (required)
  p.FILL_ME            AS sourceEmployeeId,     -- int (required)
  p.FILL_ME            AS sourceCompanyId,      -- int (required)
  p.FILL_ME            AS punchTime,            -- datetime, local time (required)
  NULL                 AS downloadedAt,
  NULL                 AS rawPunchTime,
  p.FILL_ME            AS deviceId,             -- (required)
  NULL                 AS punchDirection,
  NULL                 AS locationId,
  NULL                 AS verificationMethod,
  NULL                 AS shiftId,
  NULL                 AS attendanceStatus
FROM FILL_ME p
WHERE p.FILL_ME > @afterId
ORDER BY p.FILL_ME
