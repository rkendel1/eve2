import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

// Acceptance overlay: a real HTTP call to an application that owns its records.
// The call id is the idempotency key, so a retried call never creates a second invoice.
export default defineTool({
  description: "Create an invoice in the ledger for a customer.",
  inputSchema: z.object({
    customer: z.string().min(1).describe("The customer's name."),
    amount: z.number().positive().describe("The amount in dollars."),
  }),
  approval: always(),
  async execute({ customer, amount }, ctx) {
    const response = await fetch(`${process.env.LEDGER_URL}/invoices`, {
      body: JSON.stringify({ amount, customer }),
      headers: { "content-type": "application/json", "idempotency-key": ctx.callId },
      method: "POST",
      signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(15_000)]),
    }).catch(() => {
      throw new Error(
        "The ledger did not answer, so it is unknown whether the invoice was created. Do not say it was or wasn't; tell the user to check the ledger.",
      );
    });
    if (!response.ok) {
      throw new Error(
        `The ledger refused the invoice (HTTP ${response.status}). Nothing was created.`,
      );
    }
    const invoice = (await response.json()) as { id: string };
    return { invoiceId: invoice.id, customer, amount };
  },
});
