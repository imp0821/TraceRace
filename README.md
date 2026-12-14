# TraceRace

*Harnessing Teacher Trajectories for Speculative Small LLM Agents via State Graphs*

TraceRace helps small language model agents reuse the experience of larger models, called *teachers*. It organizes the teachers’ past actions into a **state transition graph**. At each step, TraceRace can combine fragments from several teachers, ranking them by relevance and by how useful they were in earlier runs.

During **speculative execution**, the agent starts a step while TraceRace replays the selected read operations on current data. TraceRace uses the results as a **reference view** to catch silent errors, such as missed records, without a known answer. If validation fails, it rolls back only that step and retries it without fetching the data again.

You can inspect why each step passed or failed, compare runs on a shared timeline, and export a successful run as a **reusable skill**.

## Demo

<video controls playsinline preload="none" width="100%" poster="./movie/demo-preview.png" src="./movie/demo.mp4" aria-label="TraceRace demonstration">
  <a href="./movie/demo.mp4"><img src="./movie/demo-preview.png" alt="Watch the TraceRace demonstration" width="100%"></a>
</video>

## Installation

The interactive demo uses recorded teacher traces and simulates execution, timing, and validation. It runs locally with **Node.js 20.19+** and **npm 10+**, without a backend or API keys.

Download or clone this repository, then run the following commands from its root directory.

```bash
cd demo
npm ci
npm start
```

Open <http://127.0.0.1:5174/> in your browser.
