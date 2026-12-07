# Submission checklist

The official deadline is **December 7, 2026 at 19:00 IST**. The items below are for the candidate.

1. AI assistance permission is confirmed by the candidate. Follow any disclosure requirement from the hiring team in the submission.
2. Read [FINAL_REPORT.md](FINAL_REPORT.md), [VERIFICATION.md](VERIFICATION.md), and [BENCHMARK.md](BENCHMARK.md). Run the [README setup](README.md) on the recording machine. Confirm the release gates and reproduce the demo.
3. Set up Git in the delivery folder with `git init` if using the original workspace. Before the first commit run `git status --short --ignored` and `git check-ignore -v spec/assignment.pdf spec/assignment.txt .env node_modules/`. Stage the application, dependency lockfile, migrations, README, benchmark evidence, and Postman files. Review staged filenames with `git diff --cached --name-only` and inspect the staged changes for credentials, hiring materials, runtime data, and contact PII.
4. Run the demo using synthetic contacts and record your own 5–10 minute Loom using [LOOM_SCRIPT.md](LOOM_SCRIPT.md). Explain the database-to-queue gap, retries, rate admission, deduplication, and measured scaling limits. Use [INTERVIEW_GUIDE.md](INTERVIEW_GUIDE.md) to rehearse.
5. Publish the reviewed GitHub repository and your recording. Verify both links as a reviewer, including permissions if the repository or video is private.
6. Replace placeholders in [SUBMISSION_EMAIL.md](SUBMISSION_EMAIL.md) with the verified GitHub repository, README and Loom links. Include the [Postman collection](postman/Shipmnts.postman_collection.json) and [local environment](postman/Local.postman_environment.json) as paths or attachments if requested.
7. Send the email before 19:00 IST and check that the message and attachments reached the intended recipient.
