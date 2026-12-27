# Folio — 5-minute product pitch

## Audience
Investors, advisors, and event partners who need a presentable walkthrough of what Folio does, not a financial deep-dive. Presenter uses PowerPoint notes view for the spoken 5-minute script.

## Objective
Give a timed 12-slide deck (~25 seconds per slide) that explains every live product surface: Scan, Contacts, Network, Chat, My Card, PWA/offline, ownership/export. Close with a live-demo invitation.

## Narrative arc
1. Hallway problem (paper still wins, software fails after the handshake)
2. One loop: scan, own, share, ask
3. Walk the product in user order
4. Why the combination beats scanner-only or card-only apps
5. It is already live — questions or a scan

## Slide list
1. Cover — Folio
2. The problem after the handshake
3. The product loop
4. Scan
5. Extraction intelligence
6. Contacts
7. Network
8. My Card
9. Chat and install
10. Competitive wedge
11. Already live
12. Close

## Source plan
- Product: FrontendBucket (index.html, script.js, sw.js, site.webmanifest), application/app.py
- Positioning: README.md, docs/project-story.md
- Competitor list prices and category sizes used only as context on the wedge slide (HiHello, Popl, CamCard; WiseGuy / PW Consulting)

## Visual system
- Palette: navy #1B2A4A, cream paper #F4F0E8, copper #C4A574, graphite #5C6578, off-white panels
- Type: Caladea titles, Lato body, Aptos Mono kickers
- Motifs: physical cards, paper grain, QR-adjacent geometry without readable codes, hallway/event atmosphere, calm negative space for editable type
- Density: editorial luxury, not SaaS-blue dashboards

## Imagegen plan
One 16:9 text-free plate per slide. Slide 1 sets navy/cream/copper paper-card studio language. Later slides use slide 1 as style reference. Full-bleed only when a calm region exists for titles; otherwise side-panel or texture strip.

## Asset needs
12 generated plates (`slide-01.png` … `slide-12.png`). No logos, no readable UI copy, no chart numbers in plates. Native PowerPoint chart on the wedge slide.

## Editability plan
All titles, body, cards, table, chart, footer, and speaker notes are authored PowerPoint objects. Plates are visual direction only. Speaker notes carry the spoken 5-minute script mapped to each slide.
