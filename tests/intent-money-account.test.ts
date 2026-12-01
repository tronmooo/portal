// A money account is a profile to the intent parser (2026-12-01): production
// telemetry flagged correct create_account / update_account_balance calls as
// entity_mismatch because the "$" in the message read as an expense.
import { describe, it, expect } from "vitest";
import { detectEntity } from "../shared/ai-intent";

describe("money accounts are profiles, spending stays an expense", () => {
  it.each([
    'Create a savings account called "Rainy Day" with a balance of $2,500',
    'Update the balance of my "Rainy Day" account to $2,750',
    "Open a checking account at Chase with $400",
    "Set my 401k account balance to $52,000",
  ])("%s → profile", (msg) => {
    expect(detectEntity(msg).entity).toBe("profile");
  });

  it.each([
    "I spent $30 from my checking account on gas",
    "Coffee $5",
    "Log an expense of $12 for lunch",
  ])("%s → expense", (msg) => {
    expect(detectEntity(msg).entity).toBe("expense");
  });
});
