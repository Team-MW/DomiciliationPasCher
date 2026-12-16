import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { CityIcons } from '../../utils/cityIcons';
import { useTranslation } from '../../i18n/LanguageContext';
import usePageMeta from '../../components/Seo/usePageMeta';
import { sendContactAdvisorEmail } from '../../utils/emailService';
import { DOMICILIATION_ADDRESS_ONE_LINE } from '../../../shared/company.js';
import './Villes.css';
import HeroSkyline from '../../components/HeroSkyline/HeroSkyline';

// Indexé par département : le nom de la ville est traduit (« Тулуза » en russe).
const cityImages = {
    '31': '/toulouse-capitole.jpg',
};
const cityIcons = {
    '31': CityIcons.Toulouse,
};

const benefitIcons = [
    (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" /><circle cx="12" cy="10" r="3" />
        </svg>
    ),
    (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
        </svg>
    ),
    (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 11a8.1 8.1 0 0 0-15.5-2m-.5-4v4h4" /><path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" />
        </svg>
    ),
    (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" /><line x1="2" y1="12" x2="22" y2="12" /><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
        </svg>
    ),
];

function useAnimateOnScroll() {
    const ref = useRef(null);
    useEffect(() => {
        const observer = new IntersectionObserver(
            entries => entries.forEach(e => { if (e.isIntersecting) e.target.classList.add('visible'); }),
            { threshold: 0.08, rootMargin: '0px 0px -40px 0px' }
        );
        const els = ref.current?.querySelectorAll('.animate-in') || [];
        els.forEach(el => observer.observe(el));
        return () => observer.disconnect();
    }, []);
    return ref;
}

export default function Villes() {
    const { tr } = useTranslation();
    const help = tr.villes.helpCta;

    usePageMeta({
        title: tr.villes.pageTitle,
        description: tr.seo.villes.description,
        path: '/villes',
    });

    const pageRef = useAnimateOnScroll();
    const [showAdvisor, setShowAdvisor] = useState(false);
    const [form, setForm] = useState({ nom: '', email: '', telephone: '', city: '', message: '' });
    const [formErrors, setFormErrors] = useState({});
    const [sending, setSending] = useState(false);
    const [sent, setSent] = useState(false);
    const [sendError, setSendError] = useState('');

    const openAdvisor = () => {
        setForm({ nom: '', email: '', telephone: '', city: '', message: '' });
        setFormErrors({});
        setSent(false);
        setSendError('');
        setShowAdvisor(true);
    };

    const closeAdvisor = () => {
        if (sending) return;
        setShowAdvisor(false);
    };

    const submitAdvisor = async (ev) => {
        ev.preventDefault();
        const e = {};
        if (!form.nom.trim()) e.nom = help.required;
        if (!form.email.trim()) e.email = help.required;
        else if (!/\S+@\S+\.\S+/.test(form.email)) e.email = help.emailInvalid;
        if (!form.telephone.trim()) e.telephone = help.required;
        setFormErrors(e);
        if (Object.keys(e).length || sending) return;

        setSending(true);
        setSendError('');
        try {
            await sendContactAdvisorEmail({
                nom: form.nom.trim(),
                email: form.email.trim(),
                telephone: form.telephone.trim(),
                city: form.city.trim(),
                message: form.message.trim(),
            });
            setSent(true);
        } catch {
            setSendError(help.error);
        } finally {
            setSending(false);
        }
    };

    const cities = tr.villes.cities.map(city => ({
        ...city,
        icon: cityIcons[city.zip],
        image: cityImages[city.zip],
        anchor: `ville-${city.zip}`,
    }));

    return (
        <main ref={pageRef} className="page-wrapper" style={{ background: '#FAFBFF' }}>
            {/* Hero Section */}
            <section className="villes-hero section has-skyline">
                <HeroSkyline />
                <div className="container">
                    <div className="villes-hero-inner animate-in">
                        <div className="section-eyebrow">{tr.villes.hero.eyebrow}</div>
                        <h1 className="hero-main-title">
                            {tr.villes.hero.title}<br /><span>{tr.villes.hero.titleHighlight}</span>
                        </h1>
                        <p className="hero-desc">
                            {tr.villes.hero.desc}
                        </p>
                    </div>

                    {/* Quick Jump Grid */}
                    <div className="city-quick-nav animate-in" style={{ animationDelay: '0.15s' }}>
                        {cities.map(city => (
                            <a
                                key={city.name}
                                href={`#${city.anchor}`}
                                className="quick-city-pill"
                            >
                                <span className="pill-icon">{city.icon}</span>
                                <span className="pill-name">{city.name}</span>
                            </a>
                        ))}
                    </div>
                </div>
            </section>

            {/* Benefits Banner */}
            <section className="city-benefits-bar">
                <div className="container">
                    <div className="benefits-bar-grid">
                        {tr.villes.benefits.map((b, i) => (
                            <div key={i} className="benefit-bar-item animate-in" style={{ animationDelay: `${i * 0.1}s` }}>
                                <div className="benefit-bar-icon">{benefitIcons[i]}</div>
                                <div className="benefit-bar-content">
                                    <h4>{b.title}</h4>
                                    <p>{b.desc}</p>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            </section>

            {/* Cities Detailed List */}
            <section className="section cities-detailed-section">
                <div className="container">
                    <div className="cities-full-list">
                        {cities.map((city, i) => (
                            <div
                                key={city.name}
                                className={`city-wide-card animate-in ${i % 2 === 1 ? 'is-reversed' : ''}`}
                                id={city.anchor}
                                style={{ animationDelay: `${i * 0.05}s` }}
                            >
                                <div className="cwc-image-side">
                                    {/* Image de fond pour chaque ville */}
                                    <div
                                        className="cwc-city-bg"
                                        style={{ backgroundImage: `url(${city.image})` }}
                                    />
                                </div>

                                <div className="cwc-content-side">
                                    <div className="cwc-header">
                                        <div className="cwc-badge-city">{city.region}</div>
                                        <h2 className="cwc-title">{city.name}</h2>
                                    </div>

                                    <p className="cwc-description">{city.desc}</p>

                                    <p className="cwc-address">
                                        <span className="cwc-address-label">{tr.villes.addressLabel}</span>
                                        {DOMICILIATION_ADDRESS_ONE_LINE}
                                    </p>

                                    <div className="cwc-features">
                                        {city.avantages.map(a => (
                                            <div key={a} className="cwc-feature-item">
                                                <svg className="cwc-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><polyline points="20 6 9 17 4 12" /></svg>
                                                {a}
                                            </div>
                                        ))}
                                    </div>

                                    <div className="cwc-footer">
                                        <div className="cwc-price-block">
                                            <div className="cwc-price-label">{city.priceLabel}</div>
                                            <div className="cwc-price-value">{city.priceValue}<span>{city.priceUnit}</span></div>
                                        </div>
                                        <Link to="/tarifs" className="btn btn-primary cwc-btn" id={`cta-ville-${city.zip}`}>
                                            {city.cta}
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M5 12h14M12 5l7 7-7 7" /></svg>
                                        </Link>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            </section>

            {/* Help CTA */}
            <section className="city-help-section section">
                <div className="container">
                    <div className="city-help-card animate-in">
                        <div className="ch-content">
                            <h2 className="ch-title">{help.title}</h2>
                            <p className="ch-desc">{help.desc}</p>
                        </div>
                        <div className="ch-actions">
                            <button type="button" className="btn btn-white btn-lg" onClick={openAdvisor}>
                                {help.button}
                            </button>
                            <div className="ch-trust">{help.trust}</div>
                        </div>
                    </div>
                </div>
            </section>

            {showAdvisor && (
                <div className="advisor-overlay" role="presentation" onClick={closeAdvisor}>
                    <div
                        className="advisor-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="advisor-modal-title"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <button type="button" className="advisor-close" onClick={closeAdvisor} aria-label={help.cancel}>×</button>
                        <h3 id="advisor-modal-title">{help.modalTitle}</h3>
                        <p className="advisor-hint">{help.modalHint}</p>

                        {sent ? (
                            <div className="advisor-success">
                                <p>{help.success}</p>
                                <button type="button" className="btn btn-primary" onClick={closeAdvisor}>{help.cancel}</button>
                            </div>
                        ) : (
                            <form className="advisor-form" onSubmit={submitAdvisor} noValidate>
                                <label>
                                    <span>{help.name} *</span>
                                    <input
                                        value={form.nom}
                                        onChange={(e) => setForm((f) => ({ ...f, nom: e.target.value }))}
                                        autoComplete="name"
                                        className={formErrors.nom ? 'is-error' : ''}
                                    />
                                    {formErrors.nom && <em>{formErrors.nom}</em>}
                                </label>
                                <label>
                                    <span>{help.email} *</span>
                                    <input
                                        type="email"
                                        value={form.email}
                                        onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                                        autoComplete="email"
                                        className={formErrors.email ? 'is-error' : ''}
                                    />
                                    {formErrors.email && <em>{formErrors.email}</em>}
                                </label>
                                <label>
                                    <span>{help.phone} *</span>
                                    <input
                                        type="tel"
                                        value={form.telephone}
                                        onChange={(e) => setForm((f) => ({ ...f, telephone: e.target.value }))}
                                        autoComplete="tel"
                                        className={formErrors.telephone ? 'is-error' : ''}
                                    />
                                    {formErrors.telephone && <em>{formErrors.telephone}</em>}
                                </label>
                                <label>
                                    <span>{help.city}</span>
                                    <input
                                        value={form.city}
                                        onChange={(e) => setForm((f) => ({ ...f, city: e.target.value }))}
                                    />
                                </label>
                                <label>
                                    <span>{help.message}</span>
                                    <textarea
                                        rows={3}
                                        value={form.message}
                                        onChange={(e) => setForm((f) => ({ ...f, message: e.target.value }))}
                                    />
                                </label>
                                {sendError && <p className="advisor-error">{sendError}</p>}
                                <div className="advisor-actions">
                                    <button type="button" className="btn btn-ghost" onClick={closeAdvisor} disabled={sending}>
                                        {help.cancel}
                                    </button>
                                    <button type="submit" className="btn btn-primary" disabled={sending}>
                                        {sending ? help.sending : help.submit}
                                    </button>
                                </div>
                            </form>
                        )}
                    </div>
                </div>
            )}
        </main>
    );
}
