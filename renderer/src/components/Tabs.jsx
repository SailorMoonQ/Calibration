export function Tabs({ tabs, value, onChange }) {
  return (
    <div className="tabs">
      {tabs.map(tab => (
        <button key={tab.id}
          className={"tab" + (value === tab.id ? ' active' : '')}
          aria-pressed={value === tab.id}
          title={tab.label + ' · ' + tab.sub}
          onClick={() => onChange(tab.id)}>
          <span className="tnum">{tab.num}</span>
          <span>{tab.label}<span className="tab-detail"> · {tab.sub}</span></span>
        </button>
      ))}
    </div>
  );
}
