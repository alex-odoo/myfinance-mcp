---
name: get-started
description: Start tracking money with MyFinance - the first record, a bank statement import, and the questions it answers.
---

# Get started with MyFinance

MyFinance stores the user's money records and computes every total on its server.

1. On first use, call `get_settings` and follow its `hint` and `next`: a new account starts with one purchase and its currency, or a bank statement.
2. A single purchase goes to `log_expense` (income: `log_income`). A bank statement (CSV, PDF or screenshots) goes to `import_transactions` as ONE call with every row.
3. Answer money questions with `get_summary`, `get_budget_progress`, `get_recurring` and `get_accounts`. Never add up rows yourself: the server's totals are exact.
4. MyFinance never moves money. Payments, transfers to other people and trades are outside what it does: say so plainly.
