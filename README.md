# TraceRace

*Harnessing Teacher Trajectories for Speculative Small LLM Agents via State Graphs*

**Project Page:** <https://tracerace.github.io/>

TraceRace helps small language model agents reuse the experience of larger models, called *teachers*. It organizes the teachers’ past actions into a **state transition graph**. At each step, TraceRace can combine fragments from several teachers, ranking them by relevance and by how useful they were in earlier runs.

During **speculative execution**, the agent starts a step while TraceRace replays the selected read operations on current data. TraceRace uses the results as a **reference view** to catch silent errors, such as missed records, without a known answer. If validation fails, it rolls back only that step and retries it without fetching the data again.

You can inspect why each step passed or failed, compare runs on a shared timeline, and export a successful run as a **reusable skill**.

## Demo

https://github.com/user-attachments/assets/7a1f861d-2fef-4246-a8e2-744670d0ffff

## Installation

The interactive demo uses recorded teacher traces and simulates execution, timing, and validation. It runs locally with **Node.js 20.19+** and **npm 10+**, without a backend or API keys.

Download or clone this repository, then run the following commands from its root directory.

```bash
cd demo
npm ci
npm start
```

Open <http://127.0.0.1:5174/> in your browser.
