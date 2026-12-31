cd /workspaces/codespaces-blank/MomentGrid

For one-terminal local/Codespaces development, see the [workspace startup instructions](../README.md) (`npm run dev` from the repository root).

# Select the GitHub account with push access
gh auth switch --hostname github.com --user talhatlh3
gh auth switch --hostname github.com --user talhaimran3

# Configure Git to use GitHub CLI authentication
gh auth setup-git

# Check current branch
git switch main

# Get latest remote changes
git pull --ff-only origin main

# Review your changes
git status
git diff

# Stage and commit changes
git add .
git commit -m "Describe your changes"
git push origin main


Command	                                 Purpose
npm run dev                         	Normal startup
npm run dev:ollama	                       Also starts your installed Ollama runtime
npm run dev -- --no-gateway	                  Starts without managing FreeLLMAPI

npm --prefix backend run freellmapi:start

## Ranking Studio visual recommendations

In AI Models → Usage & fallback, approve at least one image-understanding
Gemini or OpenRouter free model. Confirm the provider's free-only plan for
the current UTC day. Start the usual media worker (FFmpeg required; no
Whisper or additional Python model is needed for this feature).

In Ranking Studio, load approved free vision models, select a model or the
approved fallback chain, confirm footage rights and consent to sending
sampled images, then choose Analyze ranking. The worker sends up to five
bounded JPEG frames per video clip (one per still image), not the full video
or audio. Each clip uses one successful inference, plus one title request.
Fallbacks are bounded by the existing saved chain and usage limits; paid
models are never selected. Actual free quota is provider/account-dependent.

Review the suggested title, score, label, caption, source trim range and
countdown order. Apply individual changes, a clip, or all recommendations.
The result is stored with the existing project job; applied edits are saved
in the existing project document and can be undone/redone in Studio.
Independent timeline tracks keep their times and require review after trims
or reordering. Scores are editorial, not predicted views; sampled frames
cannot establish what happened between frames.

Run the targeted tests:

    cd backend
    TEST_FFMPEG=1 node --test tests/ranking-analysis.test.js tests/studio-jobs.test.js
    cd ../frontend
    node --test tests/ranking-recommendations.test.js

### Studio workspace storage

The previous 10-project limit is replaced with a shared, serializable storage allowance.
`STUDIO_WORKSPACE_STORAGE_MB` defaults to 5120 MiB (5 GiB) and accepts integers from 1 to 5120.
Each saved project reserves 16 MiB of logical headroom for project records; source media
and output jobs consume additional capacity. Render, extract, and workflow jobs reserve
250 MiB; proxies and voiceovers reserve 50 MiB. Completed outputs with recorded sizes
release unused capacity. Unsettled or failed jobs retain conservative reservations until
the project is deleted. Generated workflow narration is separately accounted for as an asset.
Existing per-file, project-media, job and export limits still apply.

Projects displays recorded media, reserved capacity and remaining allowance. Deleting a
project using the existing confirmation and storage cleanup releases its allocation.
No projects or media are automatically deleted. Temporary worker directories continue to
be removed by the existing worker cleanup. This is a database-backed estimate and admission
guard, not R2 billing reconciliation: externally uploaded/orphaned objects, account-wide
requests, other buckets, database billing and historical usage are not measured. Keep the
storage account on a free configuration and review its actual usage separately.
