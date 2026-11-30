type RenderNode = {
  type: string;
  value?: string;
  children?: RenderNode[];
  tagName?: string;
  properties?: Record<string, never>;
};

/** Enable Markdown editor underline markup without enabling arbitrary raw HTML. */
export function rehypeStatementUnderline() {
  return function visit(node: RenderNode) {
    if (!node.children) return;
    const frames: { opening?: RenderNode; children: RenderNode[] }[] = [{ children: [] }];
    for (const child of node.children) {
      const frame = frames[frames.length - 1];
      if (child.type === 'raw' && /^<u>$/i.test(child.value ?? '')) {
        frames.push({ opening: child, children: [] });
      } else if (child.type === 'raw' && /^<\/u>$/i.test(child.value ?? '') && frames.length > 1) {
        frames.pop();
        frames[frames.length - 1].children.push({ type: 'element', tagName: 'u', properties: {}, children: frame.children });
      } else {
        visit(child);
        frame.children.push(child);
      }
    }
    while (frames.length > 1) {
      const frame = frames.pop()!;
      frames[frames.length - 1].children.push(frame.opening!, ...frame.children);
    }
    node.children = frames[0].children;
  };
}
