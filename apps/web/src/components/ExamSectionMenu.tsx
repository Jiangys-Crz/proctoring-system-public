'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import { ChevronDown, ExternalLink, type LucideIcon } from 'lucide-react';
import styles from './ExamSectionMenu.module.css';

export type ExamMenuItem = {
  id: string;
  label: string;
  icon: LucideIcon;
  href?: string;
  onSelect?: () => void;
  current?: boolean;
  count?: number;
  disabled?: boolean;
  title?: string;
  external?: boolean;
  expanded?: boolean;
  controls?: string;
};

export type ExamMenuGroup = { id: string; label: string; icon: LucideIcon; items: ExamMenuItem[] };

type Props = { label: string; groups: ExamMenuGroup[]; compact?: boolean };

export function ExamSectionMenu({ label, groups, compact }: Props) {
  const menuId = useId();
  const visible = groups.filter(group => group.items.length);
  const active = visible.find(group => group.items.some(item => item.current))?.id ?? visible[0]?.id;
  const [choice, setChoice] = useState<{ active?: string; open?: string }>();
  const expanded = choice && choice.active === active ? choice.open : active;
  if (!visible.length) return null;
  return <nav className={styles.menu} data-compact={compact || undefined} aria-label={label}>
    {visible.map(({ id, label: name, icon: GroupIcon, items }) => {
      const open = expanded === id;
      const current = items.find(item => item.current);
      const count = items.reduce((sum, item) => sum + (item.count ?? 0), 0);
      const panelId = menuId + '-' + id;
      return <div className={styles.group} key={id}>
        <button className={styles.heading} type="button" data-current={Boolean(current) || undefined}
          aria-expanded={open} aria-controls={panelId} onClick={() => setChoice({ active, open: open ? undefined : id })}>
          <span className={styles.groupIcon}><GroupIcon size={16} aria-hidden="true" /></span>
          <span>{name}</span>
          {!open && count > 0 && <span className={styles.badge} aria-label={`待处理 ${count} 项`}>{count}</span>}
          <ChevronDown size={15} className={styles.chevron} aria-hidden="true" />
        </button>
        <ul className={styles.items} hidden={!open} id={panelId}>
          {items.map(item => <li key={item.id}><MenuItem item={item} /></li>)}
        </ul>
      </div>;
    })}
  </nav>;
}

function MenuItem({ item }: { item: ExamMenuItem }) {
  const { label, icon: Icon, href, current, onSelect, disabled, count, title, external } = item;
  const content = <><Icon size={15} aria-hidden="true" /><span>{label}</span>
    {count !== undefined && count > 0 && <span className={styles.badge}>{count}</span>}
    {external && <ExternalLink size={13} className={styles.external} aria-hidden="true" />}</>;
  if (!href || disabled) {
    return <button type="button" className={styles.item} disabled={disabled} title={title}
      aria-expanded={item.expanded} aria-controls={item.controls} onClick={onSelect}>{content}</button>;
  }
  if (external) return <a href={href} className={styles.item} target="_blank" rel="noreferrer" title={title}>{content}</a>;
  if (href.startsWith('#')) return <a href={href} className={styles.item} aria-current={current ? 'location' : undefined}>{content}</a>;
  return <Link href={href} className={styles.item} prefetch={false} aria-current={current ? 'page' : undefined} title={title}>{content}</Link>;
}
