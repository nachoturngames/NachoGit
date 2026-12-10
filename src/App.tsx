import "./App.css";

function App() {
  return (
    <div className="shell">
      <header className="toolbar">
        <span className="brand">NachoGit</span>
        <nav className="actions">
          {["Undo", "Redo", "Pull", "Push", "Branch", "Stash"].map((a) => (
            <button key={a} disabled>
              {a}
            </button>
          ))}
        </nav>
      </header>
      <aside className="sidebar">
        <h2>Branches</h2>
        <h2>Remotes</h2>
        <h2>Tags</h2>
        <h2>Stashes</h2>
      </aside>
      <main className="graph">
        <p className="empty">Open a repository to get started.</p>
      </main>
      <aside className="details">
        <h2>Commit details</h2>
      </aside>
    </div>
  );
}

export default App;
