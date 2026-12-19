// ============================================
// Pi Coding Agent Demo – Client-Side Logic
// Demonstrates how to interact with Pi via the browser
// ============================================

// Simple demo: simulate calling Pi with a command
async function runPiDemo() {
    const btn = document.getElementById('demo-btn');
    if (!btn) return;

    btn.textContent = 'Running Pi Demo…';
    btn.disabled = true;

    // In a real scenario, this would send a message to Pi
    // and wait for its response.
    // Here we simulate the flow:

    try {
        // Step 1: Define the task
        const task = 'Build a responsive landing page';
        console.log(`Task: ${task}`);

        // Step 2: Activate relevant skills
        // In reality, you'd use /skill:landmark or similar
        console.log('Activating landmark skill…');

        // Step 3: Use Pi's model selection
        // Example: switch to Claude for creative tasks
        const model = 'claude-3-opus';
        console.log(`Using model: ${model}`);

        // Step 4: Generate content
        // The actual Pi response would come from the agent
        const response = generateLandingPage();
        console.log('Pi Response:', response);

        // Step 5: Render to DOM
        renderLandingPage(response);

    } catch (err) {
        console.error('Error:', err);
    } finally {
        btn.textContent = 'Run Pi Demo';
        btn.disabled = false;
    }
}

function generateLandingPage() {
    // Simulate Pi-generated content
    return {
        title: 'Pi Coding Agent Demo Site',
        sections: [
            {
                heading: 'Welcome',
                body: 'This site was built using the Pi Coding Agent Harness. '
                          'It showcases extensibility, multi-modal tools, and seamless session management.',
                buttons: [{ id: 'btn-feature', text: 'Learn More' }]
            },
            {
                heading: 'Key Features',
                body: '• Extensible architecture with TypeScript extensions<br>• Multi-modal tools (read, write, edit, bash, grep, find, ls)<br>• Session branching & compaction<br>• Custom skills & prompt templates',
                buttons: []
            },
            {
                heading: 'How It Works',
                body: '1. Define goal → 2. Activate skills → 3. Choose model → 4. Iterate with compaction → 5. Export/Import',
                buttons: []
            }
        ]
    };
}

function renderLandingPage(data) {
    const hero = document.getElementById('content');
    if (!hero) return;

    // Replace intro section with generated content
    const intro = document.getElementById('intro');
    if (intro) {
        intro.innerHTML = `
            <h2>${data.title}</h2>
            <p>${data.body}</p>
            <button id="demo-btn" class="btn">Run Pi Demo</button>
        `;
    }

    // Add feature cards
    const featuresContainer = document.getElementById('features');
    if (featuresContainer) {
        featuresContainer.innerHTML = `
            <div class="feature-card">
                <h3>Extensible Architecture</h3>
                <p>The Pi harness is built around <em>extensions</em>, <em>skills</em>, and <em>prompt templates</em> — allowing you to customize every aspect.</p>
            </div>
            <div class="feature-card">
                <h3>Multi-Modal Interaction</h3>
                <p>Supports <code>read</code>, <code>write</code>, <code>edit</code>, <code>bash</code>, <code>grep</code>, <code>find</code>, <code>ls</code> tools.</p>
            </div>
            <div class="feature-card">
                <h3>Session Management</h3>
                <p>Branching, compaction, export, import — all built-in.</p>
            </div>
            <div class="feature-card">
                <h3>Custom Tools & Skills</h3>
                <p>Add TypeScript extensions, prompt templates, and skills on demand.</p>
            </div>
        `;
    }
}

// Initialize on load
window.addEventListener('DOMContentLoaded', () => {
    runPiDemo();
});
