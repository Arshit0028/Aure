# Critical WhatsApp alerts

This optional outbound channel is off by default. The ERP bell remains the record of every notification. No Gmail OAuth token is used. This feature does not handle inbound replies.

## Enable a pilot

1. Configure a WhatsApp Business Platform sender and obtain approval for a static, parameter-free template in the intended language. Suggested message — “You have a critical ERP alert. Sign in to your ERP account to review it.” Use the approved wording and purpose. See [Meta business policy](https://business.whatsapp.com/policy).
2. In the backend deployment secret manager set WA_ACCESS_TOKEN, WA_PHONE_NUMBER_ID (sender ID), WA_GRAPH_VERSION (supported version beginning with v), WA_CRITICAL_TEMPLATE (approved name) and WA_TEMPLATE_LANGUAGE (approved language code). Keep these out of the frontend and repository.
3. Verify number ownership with the employee through your established verification process. Set WA_VERIFIED_RECIPIENTS in the same backend configuration to a JSON object keyed by ERP user ID. Each value has an email matching the ERP login exactly and a mobile in international format including + and country code. The following is synthetic.

```json
{"000000000000000000000001":{"email":"buyer@example.test","mobile":"+12025550123"}}
```

4. Apply the configuration across all instances. The employee signs in, checks the last four digits in Profile and opts in. To change numbers, turn off alerts, verify the new number, update the binding and opt in again. Remove the binding promptly on opt-out through other channels. Monitor the business inbox for stop requests.
5. Test with a consenting test account and a new critical event in staging. Check the ERP bell and provider delivery records. Remove WA_ACCESS_TOKEN from all servers to disable delivery.

Only newly inserted CRITICAL notifications that passed ERP recipient checks qualify. Each batch sends at most one generic alert per recipient. Changes to email, mobile, sender ID, template name or language invalidate the old consent for the changed binding. Delivery is best effort with a six-second timeout. The server logs failures without message content. No delivery receipt tracking, guaranteed retries or escalation are provided. Keep existing incident response channels active.
