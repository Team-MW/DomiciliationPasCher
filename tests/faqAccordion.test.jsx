// FAQ partagée (accueil, Services, Tarifs) : une seule réponse ouverte, états ARIA cohérents, réponses fermées inertes,
// et plus aucune règle .faq-item / .faq-answer dans les CSS des pages (elles se contredisaient et laissaient
// dépasser le début des réponses fermées).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { render, screen, fireEvent } from '@testing-library/react';
import FaqAccordion from '../src/components/FaqAccordion/FaqAccordion';
import fr from '../src/i18n/fr';
import en from '../src/i18n/en';
import ru from '../src/i18n/ru';

const items = [
    { q: 'Première question ?', a: 'Première réponse.' },
    { q: 'Deuxième question ?', a: 'Deuxième réponse.' },
];

describe('FaqAccordion', () => {
    it('tout est fermé au départ ; les réponses restent dans la page mais inertes', () => {
        render(<FaqAccordion items={items} />);
        const buttons = screen.getAllByRole('button');
        expect(buttons).toHaveLength(2);
        buttons.forEach((b) => expect(b).toHaveAttribute('aria-expanded', 'false'));
        const panel = document.getElementById(buttons[0].getAttribute('aria-controls'));
        expect(panel).toHaveTextContent('Première réponse.');
        expect(panel).toHaveAttribute('inert');
        expect(panel).toHaveAttribute('aria-labelledby', buttons[0].id);
    });

    it('ouvre une seule réponse à la fois et se referme au second clic', () => {
        render(<FaqAccordion items={items} />);
        const [first, second] = screen.getAllByRole('button', { name: /question/ });
        fireEvent.click(first);
        expect(first).toHaveAttribute('aria-expanded', 'true');
        expect(document.getElementById(first.getAttribute('aria-controls'))).not.toHaveAttribute('inert');
        fireEvent.click(second);
        expect(first).toHaveAttribute('aria-expanded', 'false');
        expect(second).toHaveAttribute('aria-expanded', 'true');
        fireEvent.click(second);
        expect(second).toHaveAttribute('aria-expanded', 'false');
    });

    it('les questions sont des titres h3 (sous le h2 de la section)', () => {
        render(<FaqAccordion items={items} />);
        expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(2);
    });

    it('les pages n’ont plus leurs propres règles d’accordéon .faq-*', () => {
        for (const css of ['src/pages/Home/Home.css', 'src/pages/Services/Services.css', 'src/pages/Tarifs/Tarifs.css']) {
            const text = readFileSync(css, 'utf8');
            expect(text, css).not.toMatch(/\.faq-(item|question|answer|chevron|icon|grid|list)(?![\w-])/);
        }
    });

    it('l’encart « Une autre question ? » de l’accueil est traduit dans les trois langues', () => {
        for (const tr of [fr, en, ru]) {
            expect(tr.home.faqs.helpTitle).toBeTruthy();
            expect(tr.home.faqs.helpText).toBeTruthy();
        }
    });
});
