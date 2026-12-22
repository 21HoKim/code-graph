// Cases of codegraph/raw-html (test/lint-rules.test.ts). A line the rule must report ends in the marker below;
// every other line is one it must leave alone.

export function render(row: HTMLElement, name: string): string {
  row.innerHTML = `<b>${name}</b>`; // reported
  row.outerHTML = '<div></div>'; // reported
  row.insertAdjacentHTML('beforeend', '<i></i>'); // reported
  document.write('<p></p>'); // reported
  document.writeln('<p></p>'); // reported
  const b = document.createElement('b');
  b.textContent = name;
  row.replaceChildren(b);
  row.insertAdjacentText('beforeend', name);
  return row.innerHTML;
}
