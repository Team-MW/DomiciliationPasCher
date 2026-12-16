import { createElement } from 'react';
import { Icons } from './Icons';
import { useTranslation } from '../../../i18n/LanguageContext';

/**
 * Barre de navigation fixe en bas de l'écran, sur mobile uniquement (audit du 10/12/2026, 3.5) :
 * Tableau de bord, Courrier, Documents et « Menu » (ouvre le menu complet). Masquée par le CSS au-delà de 768 px.
 */
export default function BottomNav({ activeTab, onSelect, onOpenMenu, menuOpen = false, unreadMail = 0, docsAlert = false }) {
    const { t } = useTranslation();
    const items = [
        { id: 'overview', icon: Icons.Dashboard, label: t('espaceClient.sidebar.dashboard') },
        { id: 'mail', icon: Icons.Mail, label: t('espaceClient.sidebar.mail'), badge: unreadMail },
        { id: 'docs', icon: Icons.Folder, label: t('espaceClient.sidebar.docs'), dot: docsAlert },
    ];
    return (
        <nav className="ec-bottom-nav" aria-label={t('espaceClient.shell.bottomNavLabel')}>
            {items.map((item) => (
                <button
                    key={item.id}
                    type="button"
                    className={`ec-bottom-nav-item${activeTab === item.id ? ' is-active' : ''}`}
                    aria-current={activeTab === item.id ? 'page' : undefined}
                    onClick={() => onSelect(item.id)}
                >
                    <span className="ec-bottom-nav-icon">
                        {createElement(item.icon)}
                        {item.badge > 0 && <span className="ec-bottom-nav-badge">{item.badge}</span>}
                        {item.dot && !item.badge && <span className="ec-bottom-nav-dot" aria-hidden="true" />}
                    </span>
                    <span>{item.label}</span>
                </button>
            ))}
            <button type="button" className={`ec-bottom-nav-item${menuOpen ? ' is-active' : ''}`} aria-expanded={menuOpen} onClick={onOpenMenu}>
                <span className="ec-bottom-nav-icon">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><line x1="4" y1="7" x2="20" y2="7" /><line x1="4" y1="12" x2="20" y2="12" /><line x1="4" y1="17" x2="20" y2="17" /></svg>
                </span>
                <span>{t('espaceClient.shell.bottomMenu')}</span>
            </button>
        </nav>
    );
}
