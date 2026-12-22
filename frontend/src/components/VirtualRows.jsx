import { useVirtualizer } from '@tanstack/react-virtual';

// Real table rows retain headings, mobile card labels and variable heights.
export default function VirtualRows({ rows, columns, scroll, renderRow }) {
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroll.current,
    getItemKey: i => rows[i]._id || rows[i].id || i,
    estimateSize: () => 52,
    overscan: 8,
  });
  const visible = virtual.getVirtualItems();
  const gap = height => height > 0 && (
    <tr aria-hidden="true" style={{ height, padding: 0, border: 0 }}>
      <td colSpan={columns.length} style={{ height, padding: 0, border: 0, display: 'table-cell' }} />
    </tr>
  );
  return <>
    {gap(visible[0]?.start || 0)}
    {visible.map(({ index }) => renderRow(rows[index], index, virtual.measureElement))}
    {gap(virtual.getTotalSize() - (visible.at(-1)?.end || 0))}
  </>;
}
