import { useEffect, useId, useRef, type ReactNode } from 'react';
import { AlertCircle, ChartNoAxesCombined, LoaderCircle, X } from 'lucide-react';

export function Logo({ compact = false }: { compact?: boolean }) {
  return <div className="brand"><span className="brand-icon"><ChartNoAxesCombined size={22} strokeWidth={2.6} /></span>
    {!compact && <span><strong>组务</strong><small>工作统计</small></span>}</div>;
}

export function Modal({ title, close, children, wide = false }: { title: string; close: () => void; children: ReactNode; wide?: boolean }) {
  const modal = useRef<HTMLDialogElement>(null);
  const label = useId();
  useEffect(() => {
    const dialog = modal.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={modal} className={'dialog ' + (wide ? 'dialog-wide' : '')} aria-labelledby={label} onCancel={event => {
    event.preventDefault();
    close();
  }}>
    <div className="dialog-head"><h2 id={label}>{title}</h2><button className="icon-button" aria-label="关闭" onClick={close}><X size={21} /></button></div>
    {children}
  </dialog>;
}

export function ErrorText({ error }: { error: string }) {
  return error ? <div className="form-error" role="alert"><AlertCircle size={17} />{error}</div> : null;
}

export function Loading() {
  return <div className="empty" role="status"><LoaderCircle className="spin" size={25} />正在读取数据</div>;
}

export function Empty({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <div className="empty"><span className="empty-icon">{icon}</span><span>{children}</span></div>;
}
