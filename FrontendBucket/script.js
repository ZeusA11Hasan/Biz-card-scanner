const API_URL = window.FOLIO_API_URL || '/api';
const AUTH_TOKEN_KEY = 'folio_auth_token';
const AUTH_COOKIE_KEY = 'folio_token';
const AUTH_USER_CACHE_KEY = 'folio_auth_user';
const AUTH_MAX_AGE = 90 * 24 * 60 * 60;
const TEMP_USER_ID = 'local-dev-user';
// API Configuration done by deploy.sh (assumed to be injected via deploy.sh)
document.addEventListener('DOMContentLoaded', () => {
    console.log('DOM fully loaded');

    // Initialize contacts array in memory
    let contactsData = [];
    let isLoadingContacts = false;
    let loadContactsPromise = null;
    
    // Initialize chart objects
    window.companyDistributionChart = null;
    window.industryInsightsChart = null;
    let authReady = false;
    let authCheckPromise = null;
    let initializeAppPromise = null;
    let ignoreDetailPopUntil = 0;
    let phoneSaveSourceContact = null;
    
    if (typeof Chart !== 'undefined') {
        Chart.defaults.color = 'rgba(235, 240, 255, 0.78)';
        Chart.defaults.borderColor = 'rgba(255, 255, 255, 0.08)';
        if (Chart.defaults.font) {
            Chart.defaults.font.family = '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
        }
    }

    // Check if Chart.js is available
    if (typeof Chart === 'undefined') {
        console.error('Chart.js is not loaded properly. Loading from CDN...');
        // Try to load Chart.js dynamically
        const chartScript = document.createElement('script');
        chartScript.src = '/vendor/chart.min.js?v=1';
        chartScript.onload = () => console.log('Chart.js loaded dynamically');
        chartScript.onerror = (e) => console.error('Failed to load Chart.js dynamically', e);
        document.head.appendChild(chartScript);
    } else {
        console.log('Chart.js is available');
    }

    // DOM elements
    const resetBtn = document.getElementById('resetBtn');
    const previewImage = document.getElementById('previewImage');
    const processingStatus = document.getElementById('processingStatus');
    const fileUpload = document.getElementById('fileUpload');
    const contactsList = document.getElementById('contactsList');
    const noContacts = document.getElementById('noContacts');
    const contactsLoading = document.getElementById('contactsLoading');
    const searchContacts = document.getElementById('searchContacts');
    const filterByTag = document.getElementById('filterByTag');
    const filterByIndustry = document.getElementById('filterByIndustry');
    const filterFollowUp = document.getElementById('filterFollowUp');
    const followUpHint = document.getElementById('followUpHint');
    const sortContacts = document.getElementById('sortContacts');
    const exportCsvBtn = document.getElementById('exportCsvBtn');
    const myCardBtn = document.getElementById('myCardBtn');
    const myCardContent = document.getElementById('myCardContent');
    const publicCardContent = document.getElementById('publicCardContent');
    const CONTACTS_IDB_NAME = 'folio_offline';
    const CONTACTS_IDB_STORE = 'contacts_cache';
    const MY_CARD_PREFIX = 'folio_my_card_';

    function normalizeEmail(email) {
        return (email || '').trim().toLowerCase();
    }

    function normalizePhone(phone) {
        return (phone || '').toString().replace(/\D/g, '');
    }

    function escapeVCardValue(value) {
        return (value || '').toString()
            .replace(/\\/g, '\\\\')
            .replace(/\r\n/g, '\\n')
            .replace(/\n/g, '\\n')
            .replace(/\r/g, '\\n')
            .replace(/,/g, '\\,')
            .replace(/;/g, '\\;');
    }

    function normalizeHref(value) {
        const raw = (value || '').trim();
        if (!raw) return '';
        if (/^(https?:|mailto:|tel:)/i.test(raw)) return raw;
        return `https://${raw}`;
    }

    function splitPersonName(fullName) {
        const parts = (fullName || '').trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return { first: '', last: '' };
        if (parts.length === 1) return { first: parts[0], last: '' };
        return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
    }

    function phoneNumbers(phone) {
        return String(phone || '')
            .split(/[/|,;]+/)
            .map((part) => part.trim())
            .filter(Boolean);
    }

    function firstPhoneNumber(phone) {
        const listed = phoneNumbers(phone);
        const raw = listed[0] || String(phone || '').trim();
        return raw.replace(/[^\d+]/g, '') || raw;
    }

    function buildVCard(person) {
        const name = person.name || '';
        const { first, last } = splitPersonName(name);
        const lines = [
            'BEGIN:VCARD',
            'VERSION:3.0',
        ];
        if (name) {
            lines.push(`N:${escapeVCardValue(last)};${escapeVCardValue(first)};;;`);
            lines.push(`FN:${escapeVCardValue(name)}`);
        }
        if (person.company) lines.push(`ORG:${escapeVCardValue(person.company)}`);
        if (person.title) lines.push(`TITLE:${escapeVCardValue(person.title)}`);
        if (person.email) lines.push(`EMAIL;TYPE=INTERNET,WORK:${escapeVCardValue(person.email)}`);
        phoneNumbers(person.phone).forEach((phone, index) => {
            const type = index === 0 ? 'CELL,VOICE' : 'VOICE';
            lines.push(`TEL;TYPE=${type}:${escapeVCardValue(phone)}`);
        });
        if (person.address) lines.push(`ADR;TYPE=WORK:;;${escapeVCardValue(person.address)};;;`);
        if (person.website) lines.push(`URL:${escapeVCardValue(normalizeHref(person.website))}`);
        if (person.profileUrl) lines.push(`URL:${escapeVCardValue(person.profileUrl)}`);
        ['linkedin', 'twitter', 'instagram', 'github'].forEach((key) => {
            const href = normalizeHref(person[key]);
            if (href) lines.push(`URL;TYPE=${key}:${escapeVCardValue(href)}`);
        });
        const photo = person.avatar || person.avatarUrl || '';
        if (/^https?:/i.test(photo)) lines.push(`PHOTO;VALUE=URI:${photo}`);
        const note = person.bio || person.notes;
        if (note) lines.push(`NOTE:${escapeVCardValue(note)}`);
        lines.push('END:VCARD');
        return lines.join('\r\n');
    }

    function contactShareText(person) {
        return [
            person.name,
            [person.title, person.company].filter(Boolean).join(' · '),
            person.email,
            person.phone,
            person.website || person.linkedin,
        ].filter(Boolean).join('\n');
    }

    function downloadBlob(blob, filename) {
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
    }

    async function copyTextToClipboard(text) {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
    }

    async function shareVCardContent(vcardContent, person, filename) {
        const safeName = (filename || person.name || 'contact').replace(/[^\w.-]+/g, '_');
        const fileName = safeName.endsWith('.vcf') ? safeName : `${safeName}.vcf`;
        const blob = new Blob([vcardContent], { type: 'text/vcard' });
        const file = new File([blob], fileName, { type: 'text/vcard' });
        const shareData = {
            title: person.name || 'Contact',
            text: contactShareText(person),
            files: [file],
        };
        try {
            if (navigator.share && (!navigator.canShare || navigator.canShare(shareData))) {
                await navigator.share(shareData);
                return 'shared';
            }
        } catch (err) {
            if (err && err.name === 'AbortError') return 'aborted';
        }
        try {
            if (navigator.share) {
                await navigator.share({ title: person.name || 'Contact', text: contactShareText(person) });
                return 'shared-text';
            }
        } catch (err) {
            if (err && err.name === 'AbortError') return 'aborted';
        }
        downloadBlob(blob, fileName);
        await copyTextToClipboard(contactShareText(person));
        return 'fallback';
    }

    function findDuplicateContacts(newContact, allContacts) {
        const email = normalizeEmail(newContact.email);
        const phone = normalizePhone(newContact.phone);
        return (allContacts || []).filter((c) => {
            if (!c || c.cardId === newContact.cardId) return false;
            const emailMatch = email && normalizeEmail(c.email) === email;
            const phoneMatch = phone && phone.length >= 7 && normalizePhone(c.phone) === phone;
            return emailMatch || phoneMatch;
        });
    }

    function warnIfDuplicates(newContacts) {
        const pool = [...contactsData];
        (newContacts || []).forEach((nc) => {
            if (!nc) return;
            const dups = findDuplicateContacts(nc, pool);
            if (dups.length) {
                const names = dups.map((d) => d.name || 'Unknown').slice(0, 3).join(', ');
                showToast(`Possible duplicate: ${nc.name || 'New contact'} matches ${names}`, 'warning');
            }
            pool.push(nc);
        });
    }

    function parseTagsInput(value) {
        if (Array.isArray(value)) return value.map((t) => String(t).trim()).filter(Boolean);
        return String(value || '').split(',').map((t) => t.trim()).filter(Boolean);
    }

    function getFollowUpStatus(followUpDate) {
        if (!followUpDate) return null;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const due = new Date(followUpDate + 'T00:00:00');
        if (Number.isNaN(due.getTime())) return null;
        const diffDays = Math.round((due - today) / 86400000);
        if (diffDays < 0) return 'overdue';
        if (diffDays <= 7) return 'dueSoon';
        return 'upcoming';
    }

    function formatFollowUpLabel(followUpDate) {
        const status = getFollowUpStatus(followUpDate);
        if (!status) return '';
        if (status === 'overdue') return `Overdue ${followUpDate}`;
        if (status === 'dueSoon') return `Due ${followUpDate}`;
        return `Follow-up ${followUpDate}`;
    }

    function myCardStorageKey() {
        return `${MY_CARD_PREFIX}${userId || TEMP_USER_ID}`;
    }

    function loadMyCard() {
        try {
            const raw = localStorage.getItem(myCardStorageKey());
            return raw ? JSON.parse(raw) : {};
        } catch (e) {
            return {};
        }
    }

    function saveMyCard(card) {
        localStorage.setItem(myCardStorageKey(), JSON.stringify(card));
    }

    function openContactsIdb() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(CONTACTS_IDB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(CONTACTS_IDB_STORE)) {
                    db.createObjectStore(CONTACTS_IDB_STORE);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    function contactsCacheKey() {
        return `user:${userId || TEMP_USER_ID}`;
    }

    async function cacheContactsSnapshot(contacts) {
        try {
            const db = await openContactsIdb();
            const ownerId = userId || TEMP_USER_ID;
            await new Promise((resolve, reject) => {
                const tx = db.transaction(CONTACTS_IDB_STORE, 'readwrite');
                const store = tx.objectStore(CONTACTS_IDB_STORE);
                const payload = {
                    userId: ownerId,
                    contacts,
                    savedAt: Date.now(),
                };
                store.put(payload, contactsCacheKey());
                // Keep legacy key in sync for older builds, but always scoped to current user.
                store.put(payload, 'latest');
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
            db.close();
        } catch (e) {
            console.warn('Could not cache contacts offline:', e);
        }
    }

    async function loadCachedContactsSnapshot() {
        try {
            const db = await openContactsIdb();
            const ownerId = userId || TEMP_USER_ID;
            const record = await new Promise((resolve, reject) => {
                const tx = db.transaction(CONTACTS_IDB_STORE, 'readonly');
                const store = tx.objectStore(CONTACTS_IDB_STORE);
                const req = store.get(contactsCacheKey());
                req.onsuccess = () => {
                    if (req.result) {
                        resolve(req.result);
                        return;
                    }
                    // Fallback for older caches — only use if same signed-in user.
                    const legacy = store.get('latest');
                    legacy.onsuccess = () => resolve(legacy.result);
                    legacy.onerror = () => reject(legacy.error);
                };
                req.onerror = () => reject(req.error);
            });
            db.close();
            if (
                record
                && Array.isArray(record.contacts)
                && (record.userId === ownerId || (!record.userId && ownerId === TEMP_USER_ID))
            ) {
                return record.contacts;
            }
        } catch (e) {
            console.warn('Could not load cached contacts:', e);
        }
        return null;
    }

    function csvEscape(value) {
        const str = value == null ? '' : String(value);
        if (/[",\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
        return str;
    }

    function exportContactsCsv(contacts) {
        const cols = ['name', 'title', 'company', 'department', 'industry', 'specialty', 'email', 'phone', 'website', 'address', 'notes', 'tags', 'followUpDate', 'dateAdded'];
        const rows = [cols.join(',')];
        contacts.forEach((c) => {
            rows.push(cols.map((key) => {
                if (key === 'tags') return csvEscape(Array.isArray(c.tags) ? c.tags.join('; ') : (c.tags || ''));
                return csvEscape(c[key] || '');
            }).join(','));
        });
        downloadBlob(new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8' }), 'folio-contacts.csv');
    }

    const scanTab = document.getElementById('scanTab');
    const contactsTab = document.getElementById('contactsTab');
    const networkTab = document.getElementById('networkTab');
    const referralsTab = document.getElementById('referralsTab');
    const adminTab = document.getElementById('adminTab');
    const scanContent = document.getElementById('scanContent');
    const contactsContent = document.getElementById('contactsContent');
    const networkContent = document.getElementById('networkContent');
    const referralsContent = document.getElementById('referralsContent');
    const adminContent = document.getElementById('adminContent');
    let referDraftContact = null;
    let referralsCache = { given: [], received: [] };
    let referralsPane = 'received';
    let isAdminUser = false;
    let adminUsersCache = [];
    let adminContactsCache = [];
    let adminSelectedUserId = null;
    let adminSelectedContactKey = null;
    const signInModal = document.getElementById('signInModal');
    const signInForm = document.getElementById('signInForm');
    const signInError = document.getElementById('signInError');
    const signInTitle = document.getElementById('signInTitle');
    const signInSubmitLabel = document.getElementById('signInSubmitLabel');
    const signInModeToggle = document.getElementById('signInModeToggle');
    const googleSignInWrap = document.getElementById('googleSignInWrap');
    const googleSignInBtn = document.getElementById('googleSignInBtn');
    const signInPreparing = document.getElementById('signInPreparing');
    const signInReady = document.getElementById('signInReady');
    let signInIsRegister = false;
    let googleSignInSetupPromise = null;
    const signOutBtn = document.getElementById('signOutBtn');
    const toast = document.getElementById('toast');
    const toastMessage = document.getElementById('toastMessage');
    const networkGraph = document.getElementById('networkGraph');
    const clusterStats = document.getElementById('clusterStats');
    const topCompanies = document.getElementById('topCompanies');
    const uploadProgress = document.getElementById('uploadProgress');
    const thumbnailGallery = document.getElementById('thumbnailGallery');
    const scanCompleteMessage = document.getElementById('scanCompleteMessage');
    const goToContacts = document.getElementById('goToContacts');
    const editContactModal = document.getElementById('editContactModal');
    const editContactForm = document.getElementById('editContactForm');
    const editCardId = document.getElementById('editCardId');
    const editName = document.getElementById('editName');
    const editCompany = document.getElementById('editCompany');
    const editDepartment = document.getElementById('editDepartment');
    const editTitle = document.getElementById('editTitle');
    const editEmail = document.getElementById('editEmail');
    const editPhone = document.getElementById('editPhone');
    const editAddress = document.getElementById('editAddress');
    const editWebsite = document.getElementById('editWebsite');
    const cancelEditBtn = document.getElementById('cancelEditBtn');
    const deleteAllModal = document.getElementById('deleteAllModal');
    const deleteAllBtn = document.getElementById('deleteAllBtn');
    const cancelDeleteAllBtn = document.getElementById('cancelDeleteAllBtn');
    const confirmDeleteAllBtn = document.getElementById('confirmDeleteAllBtn');
    // Chat elements
    const chatButton = document.getElementById('chatButton');
    const chatWindow = document.getElementById('chatWindow');
    const closeChat = document.getElementById('closeChat');
    const chatMessages = document.getElementById('chatMessages');
    const chatForm = document.getElementById('chatForm');
    const chatInput = document.getElementById('chatInput');

    // Chat state
    let chatHistory = [];
    const chatWelcome = document.getElementById('chatWelcome');
    const chatSendBtn = document.getElementById('chatSendBtn');

    function hideChatWelcome() {
        if (chatWelcome) chatWelcome.classList.add('is-hidden');
    }

    function addMessage(message, isUser = false, matches = []) {
        if (!chatMessages) return;
        hideChatWelcome();
        const messageDiv = document.createElement('div');
        messageDiv.className = `chat-row ${isUser ? 'chat-row--user' : 'chat-row--ai'}`;

        if (!isUser) {
            const avatar = document.createElement('div');
            avatar.className = 'chat-row__avatar';
            avatar.innerHTML = '<img src="/assets/mascot-chat.svg" alt="">';
            messageDiv.appendChild(avatar);
        }

        const messageContent = document.createElement('div');
        messageContent.className = `chat-bubble ${isUser ? 'chat-bubble--user' : 'chat-bubble--ai'}`;

        if (!isUser) {
            messageContent.innerHTML = message.replace(/\n/g, '<br>');
        } else {
            messageContent.textContent = message;
        }

        if (!isUser && matches.length) {
            const cards = renderChatMatches(matches);
            if (cards.childElementCount) {
                const stack = document.createElement('div');
                stack.className = 'chat-row__stack';
                stack.appendChild(messageContent);
                stack.appendChild(cards);
                messageDiv.appendChild(stack);
            } else {
                messageDiv.appendChild(messageContent);
            }
        } else {
            messageDiv.appendChild(messageContent);
        }
        chatMessages.appendChild(messageDiv);
        chatMessages.scrollTop = chatMessages.scrollHeight;
        chatHistory.push({ message, isUser });
    }

    function showChat() {
        switchToTab('network');
    }

    function clearChatSheetPosition() {
        if (!chatWindow) return;
        chatWindow.style.top = '';
        chatWindow.style.bottom = '';
        chatWindow.style.height = '';
        chatWindow.style.maxHeight = '';
        chatWindow.style.transform = '';
    }

    function hideChat() {
        chatWindow?.classList.add('hidden');
        document.body.classList.remove('chat-open');
        document.body.classList.remove('keyboard-open');
        clearChatSheetPosition();
        document.documentElement.style.setProperty('--keyboard-inset', '0px');
        chatButton?.classList.remove('tab-active');
        if (!scanContent.classList.contains('hidden')) {
            scanTab.classList.add('tab-active');
            setNavCurrent(scanTab);
        } else if (!contactsContent.classList.contains('hidden')) {
            contactsTab.classList.add('tab-active');
            setNavCurrent(contactsTab);
        } else if (!networkContent.classList.contains('hidden')) {
            networkTab.classList.add('tab-active');
            setNavCurrent(networkTab);
        } else if (myCardContent && !myCardContent.classList.contains('hidden')) {
            myCardBtn?.classList.add('is-active');
        }
    }

    async function handleChatMessage(message) {
        if (!chatMessages) return;
        try {
            const typingDiv = document.createElement('div');
            typingDiv.id = 'aiTypingIndicator';
            typingDiv.className = 'chat-row chat-row--ai';
            typingDiv.innerHTML = `
                <div class="chat-row__avatar"><img src="/assets/mascot-chat.svg" alt=""></div>
                <div class="chat-typing" aria-label="Folio is typing">
                    <span></span><span></span><span></span>
                </div>
            `;
            chatMessages.appendChild(typingDiv);
            chatMessages.scrollTop = chatMessages.scrollHeight;

            const response = await fetch(`${API_URL}/chat`, {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({
                    message,
                    userId,
                    contacts: contactsData.map((contact) => ({
                        cardId: contact.cardId,
                        name: contact.name || '',
                        title: contact.title || '',
                        company: contact.company || '',
                        department: contact.department || '',
                        industry: contact.industry || '',
                        specialty: contact.specialty || '',
                        email: contact.email || '',
                        phone: contact.phone || '',
                        website: contact.website || '',
                        address: contact.address || '',
                        notes: contact.notes || '',
                        tags: contact.tags || [],
                        followUpDate: contact.followUpDate || '',
                        dateAdded: contact.dateAdded || ''
                    }))
                })
            });

            if (!response.ok) {
                const typingIndicator = document.getElementById('aiTypingIndicator');
                if (typingIndicator) typingIndicator.remove();
                throw new Error('Failed to get response from chat service');
            }

            const data = await response.json();
            const typingIndicator = document.getElementById('aiTypingIndicator');
            if (typingIndicator) typingIndicator.remove();
            addMessage(data.response, false, Array.isArray(data.matches) ? data.matches : []);
        } catch (error) {
            const typingIndicator = document.getElementById('aiTypingIndicator');
            if (typingIndicator) typingIndicator.remove();
            console.error('Error handling chat message:', error);
            addMessage('I apologize, but I encountered an error processing your request. Please try again.');
        }
    }

    // Chat event listeners
    chatButton?.addEventListener('click', showChat);
    closeChat?.addEventListener('click', hideChat);

    document.querySelectorAll('.chat-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            const prompt = chip.getAttribute('data-prompt');
            if (!prompt || !chatInput || !chatForm) return;
            chatInput.value = prompt;
            chatForm.requestSubmit();
        });
    });

    chatForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const message = chatInput?.value.trim();
        if (!message) return;

        if (chatSendBtn && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            chatSendBtn.classList.remove('is-sending');
            void chatSendBtn.offsetWidth;
            chatSendBtn.classList.add('is-sending');
            window.setTimeout(() => chatSendBtn.classList.remove('is-sending'), 560);
        }

        addMessage(message, true);
        if (chatInput) chatInput.value = '';
        await handleChatMessage(message);
    });

    // Close chat on escape key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && chatWindow && !chatWindow.classList.contains('hidden')) {
            hideChat();
        }
    });

    const networkChatWelcome = document.getElementById('networkChatWelcome');
    const networkChatMessages = document.getElementById('networkChatMessages');
    const networkChatForm = document.getElementById('networkChatForm');
    const networkChatInput = document.getElementById('networkChatInput');
    const networkChatSendBtn = document.getElementById('networkChatSendBtn');
    let networkChatBusy = false;

    function updateNetworkAssistantCopy() {
        const lead = document.getElementById('networkLead');
        if (!lead) return;
        if (!contactsData.length) {
            lead.textContent = 'Scan a card, then ask who to call or who to refer.';
        } else {
            const count = contactsData.length;
            lead.textContent = `Ask about ${count} saved card${count === 1 ? '' : 's'}.`;
        }
        fitNetworkAssistant();
    }

    function fitNetworkAssistant() {
        const panel = document.getElementById('networkAssistant');
        const section = document.getElementById('networkContent');
        if (!panel || !section || section.classList.contains('hidden')) return;
        const nav = document.querySelector('.pill-nav');
        const navRect = nav ? nav.getBoundingClientRect() : null;
        const sidebar = Boolean(navRect && navRect.height > navRect.width + 40);
        const limit = sidebar
            ? window.innerHeight - 16
            : (navRect ? navRect.top : window.innerHeight);
        const top = panel.getBoundingClientRect().top;
        const height = Math.max(320, Math.floor(limit - top - 12));
        panel.style.height = `${height}px`;
    }

    function hideNetworkChatWelcome() {
        networkChatWelcome?.classList.add('is-hidden');
    }

    function addNetworkChatMessage(message, isUser = false, matches = []) {
        if (!networkChatMessages) return;
        hideNetworkChatWelcome();
        const messageDiv = document.createElement('div');
        messageDiv.className = `chat-row ${isUser ? 'chat-row--user' : 'chat-row--ai'}`;

        if (!isUser) {
            const avatar = document.createElement('div');
            avatar.className = 'chat-row__avatar';
            avatar.innerHTML = '<img src="/assets/mascot-chat.svg" alt="">';
            messageDiv.appendChild(avatar);
        }

        const messageContent = document.createElement('div');
        messageContent.className = `chat-bubble ${isUser ? 'chat-bubble--user' : 'chat-bubble--ai'}`;
        if (!isUser) {
            messageContent.innerHTML = escapeHtml(message).replace(/\n/g, '<br>');
        } else {
            messageContent.textContent = message;
        }

        if (!isUser && matches.length) {
            const cards = renderChatMatches(matches);
            if (cards.childElementCount) {
                const stack = document.createElement('div');
                stack.className = 'chat-row__stack';
                stack.appendChild(messageContent);
                stack.appendChild(cards);
                messageDiv.appendChild(stack);
            } else {
                messageDiv.appendChild(messageContent);
            }
        } else {
            messageDiv.appendChild(messageContent);
        }

        networkChatMessages.appendChild(messageDiv);
        networkChatMessages.scrollTop = networkChatMessages.scrollHeight;
    }

    function chatContactPayload() {
        return contactsData.map((contact) => ({
            cardId: contact.cardId,
            name: contact.name || '',
            title: contact.title || '',
            company: contact.company || '',
            department: contact.department || '',
            industry: contact.industry || '',
            specialty: contact.specialty || '',
            email: contact.email || '',
            phone: contact.phone || '',
            website: contact.website || '',
            address: contact.address || '',
            notes: contact.notes || '',
            tags: contact.tags || [],
            followUpDate: contact.followUpDate || '',
            dateAdded: contact.dateAdded || ''
        }));
    }

    async function handleNetworkChatMessage(message) {
        if (!networkChatMessages) return;
        const typingDiv = document.createElement('div');
        typingDiv.id = 'networkAiTypingIndicator';
        typingDiv.className = 'chat-row chat-row--ai';
        typingDiv.innerHTML = `
            <div class="chat-row__avatar"><img src="/assets/mascot-chat.svg" alt=""></div>
            <div class="chat-typing" aria-label="Folio is typing">
                <span></span><span></span><span></span>
            </div>
        `;
        networkChatMessages.appendChild(typingDiv);
        networkChatMessages.scrollTop = networkChatMessages.scrollHeight;

        try {
            const response = await fetch(`${API_URL}/chat`, {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({
                    message,
                    userId,
                    contacts: chatContactPayload()
                })
            });

            document.getElementById('networkAiTypingIndicator')?.remove();
            if (!response.ok) throw new Error('Failed to get response from chat service');

            const data = await response.json();
            addNetworkChatMessage(data.response || 'I could not answer that from your saved cards.', false, Array.isArray(data.matches) ? data.matches : []);
        } catch (error) {
            document.getElementById('networkAiTypingIndicator')?.remove();
            console.error('Error handling network chat message:', error);
            addNetworkChatMessage('I could not reach the assistant just now. Please try again.');
        }
    }

    async function submitNetworkChat(message) {
        const text = (message || '').trim();
        if (!text || networkChatBusy) return;
        networkChatBusy = true;
        if (networkChatSendBtn) networkChatSendBtn.disabled = true;

        if (networkChatSendBtn && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            networkChatSendBtn.classList.remove('is-sending');
            void networkChatSendBtn.offsetWidth;
            networkChatSendBtn.classList.add('is-sending');
            window.setTimeout(() => networkChatSendBtn.classList.remove('is-sending'), 560);
        }

        addNetworkChatMessage(text, true);
        if (networkChatInput) networkChatInput.value = '';
        try {
            await handleNetworkChatMessage(text);
        } finally {
            networkChatBusy = false;
            if (networkChatSendBtn) networkChatSendBtn.disabled = false;
            networkChatInput?.focus();
        }
    }

    document.querySelectorAll('.network-chat-chip').forEach((chip) => {
        chip.addEventListener('click', () => {
            const prompt = chip.getAttribute('data-prompt');
            if (prompt) submitNetworkChat(prompt);
        });
    });

    networkChatForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await submitNetworkChat(networkChatInput?.value || '');
    });

    // Keep chat above the soft keyboard; hide dock while typing on mobile
    (function setupKeyboardNavHide() {
        const KEYBOARD_GAP = 80;
        const root = document.documentElement;
        let focusedEditable = false;
        let baselineHeight = window.visualViewport
            ? window.visualViewport.height
            : window.innerHeight;

        function isEditable(el) {
            if (!el || el === document.body) return false;
            const tag = el.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
                if (tag === 'INPUT') {
                    const type = (el.type || '').toLowerCase();
                    if (['button', 'checkbox', 'radio', 'submit', 'reset', 'file', 'hidden', 'range', 'color'].includes(type)) {
                        return false;
                    }
                }
                return true;
            }
            return !!el.isContentEditable;
        }

        function isMobileNav() {
            return window.matchMedia('(max-width: 767px)').matches;
        }

        function pinChatToVisualViewport(vv, keyboardInset) {
            if (!chatWindow || chatWindow.classList.contains('hidden') || !isMobileNav()) {
                clearChatSheetPosition();
                return;
            }

            // Pin the sheet inside the visible viewport so the composer stays above the keyboard
            const top = Math.round((vv?.offsetTop || 0) + 8);
            const height = Math.round(Math.max(220, (vv?.height || window.innerHeight) - 16));
            chatWindow.style.top = `${top}px`;
            chatWindow.style.bottom = 'auto';
            chatWindow.style.height = `${height}px`;
            chatWindow.style.maxHeight = `${height}px`;
            chatWindow.style.transform = 'translateX(-50%)';
            root.style.setProperty('--keyboard-inset', `${Math.round(keyboardInset)}px`);
            root.style.setProperty('--vv-height', `${Math.round(vv?.height || window.innerHeight)}px`);
        }

        function syncViewportInsets() {
            const vv = window.visualViewport;
            const vvHeight = vv ? vv.height : window.innerHeight;
            const vvOffsetTop = vv ? vv.offsetTop : 0;
            // Use baseline (keyboard-closed) height — innerHeight often shrinks with the keyboard on iOS
            const keyboardInset = Math.max(0, baselineHeight - vvHeight - vvOffsetTop);

            root.style.setProperty('--vv-height', `${Math.round(vvHeight)}px`);
            root.style.setProperty('--keyboard-inset', `${Math.round(keyboardInset)}px`);

            const open = focusedEditable && keyboardInset > KEYBOARD_GAP;
            document.body.classList.toggle('keyboard-open', open);

            if (open && document.body.classList.contains('chat-open')) {
                pinChatToVisualViewport(vv, keyboardInset);
            } else if (document.body.classList.contains('chat-open') && isMobileNav()) {
                // Chat open, keyboard closed — restore CSS-driven layout
                clearChatSheetPosition();
            } else if (!document.body.classList.contains('chat-open')) {
                clearChatSheetPosition();
            }
        }

        function refreshBaseline() {
            if (document.body.classList.contains('keyboard-open')) return;
            baselineHeight = window.visualViewport
                ? window.visualViewport.height
                : window.innerHeight;
        }

        document.addEventListener('focusin', (e) => {
            if (!isEditable(e.target)) return;
            focusedEditable = true;
            syncViewportInsets();
            requestAnimationFrame(() => setTimeout(syncViewportInsets, 120));
            setTimeout(syncViewportInsets, 350);
        });

        document.addEventListener('focusout', () => {
            setTimeout(() => {
                focusedEditable = isEditable(document.activeElement);
                syncViewportInsets();
                if (!focusedEditable) {
                    root.style.setProperty('--keyboard-inset', '0px');
                    clearChatSheetPosition();
                    document.body.classList.remove('keyboard-open');
                    refreshBaseline();
                }
            }, 0);
        });

        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', () => {
                syncViewportInsets();
                refreshBaseline();
            });
            window.visualViewport.addEventListener('scroll', syncViewportInsets);
        }
        window.addEventListener('resize', () => {
            syncViewportInsets();
            refreshBaseline();
        });

        syncViewportInsets();
    })();

    // Debug: Log all critical elements
    console.log('DOM Elements:', {
        uploadProgress: uploadProgress,
        thumbnailGallery: thumbnailGallery,
        processingStatus: processingStatus
    });

    // Warn if processingStatus is missing but proceed
    if (!processingStatus) {
        console.warn('processingStatus element is missing; scan progress updates will be skipped.');
    }

    // Early return if uploadProgress or thumbnailGallery are missing (fatal)
    if (!uploadProgress || !thumbnailGallery) {
        console.error('Critical DOM elements are missing:', {
            uploadProgress: !!uploadProgress,
            thumbnailGallery: !!thumbnailGallery,
            processingStatus: !!processingStatus
        });
        return;
    }

    // Global variables
    let userId = null; // Store the Cognito userId (sub)

    // Toast notification function
    function showToast(message, type = 'error') {
        let toast = document.getElementById('toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'toast';
            document.body.appendChild(toast);
        }

        toast.style.background = type === 'success' ? 'var(--success)'
            : type === 'warning' ? 'var(--copper)'
            : 'var(--ink)';
        toast.style.color = type === 'warning' ? 'var(--ink)' : '#fff';
        toast.textContent = message;
        toast.classList.remove('hidden');

        setTimeout(() => {
            toast.classList.add('hidden');
        }, 3000);
    }

    function setUploadShimmer(active) {
        const shimmer = document.getElementById('uploadShimmer');
        const mascot = document.getElementById('scanMascot');
        const mascotLive = document.getElementById('scanMascotLive');
        if (shimmer) shimmer.classList.toggle('is-active', !!active);
        const src = active ? '/assets/mascot-scanning.svg' : '/assets/mascot-idle.svg';
        if (mascot) mascot.src = src;
        if (mascotLive) mascotLive.src = src;
    }

    function setScanProcessing(active, title, sub) {
        document.body.classList.toggle('scan-processing', !!active);
        const loader = document.getElementById('scanLoader');
        loader?.classList.toggle('hidden', !active);
        if (title) {
            const titleEl = document.getElementById('scanLoaderTitle');
            if (titleEl) titleEl.textContent = title;
        }
        if (sub) {
            const subEl = document.getElementById('scanLoaderSub');
            if (subEl) subEl.textContent = sub;
        }
        if (active) {
            document.body.classList.remove('camera-live');
        }
    }

    function celebrateScanSuccess() {
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const burst = document.createElement('div');
        burst.className = 'celebration-burst';
        const colors = ['#c4a574', '#1b2a4a', '#e8ecf4', '#f3eadc', '#067647'];
        for (let i = 0; i < 18; i++) {
            const speck = document.createElement('span');
            speck.style.left = `${20 + Math.random() * 60}%`;
            speck.style.top = `${55 + Math.random() * 25}%`;
            speck.style.background = colors[i % colors.length];
            speck.style.animationDelay = `${Math.random() * 120}ms`;
            burst.appendChild(speck);
        }
        document.body.appendChild(burst);
        setTimeout(() => burst.remove(), 1000);
        const mascot = document.getElementById('scanMascot');
        const mascotLive = document.getElementById('scanMascotLive');
        if (mascot) mascot.src = '/assets/mascot-success.svg';
        if (mascotLive) mascotLive.src = '/assets/mascot-success.svg';
    }

    // Authentication Functions
    function readAuthCookie() {
        try {
            const parts = (document.cookie || '').split(';');
            for (let i = 0; i < parts.length; i += 1) {
                const [name, ...rest] = parts[i].trim().split('=');
                if (name === AUTH_COOKIE_KEY) {
                    return decodeURIComponent(rest.join('=') || '');
                }
            }
        } catch (e) { /* ignore */ }
        return '';
    }

    function writeAuthCookie(token) {
        try {
            const secure = window.location.protocol === 'https:' ? '; Secure' : '';
            if (token) {
                document.cookie = `${AUTH_COOKIE_KEY}=${encodeURIComponent(token)}; Path=/; Max-Age=${AUTH_MAX_AGE}; SameSite=Lax${secure}`;
            } else {
                document.cookie = `${AUTH_COOKIE_KEY}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
            }
        } catch (e) { /* ignore */ }
    }

    function getAuthToken() {
        try {
            const stored = localStorage.getItem(AUTH_TOKEN_KEY) || '';
            if (stored) return stored;
        } catch (e) { /* ignore */ }
        return readAuthCookie();
    }

    function setAuthToken(token) {
        try {
            if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
            else localStorage.removeItem(AUTH_TOKEN_KEY);
        } catch (e) { /* ignore */ }
        writeAuthCookie(token || '');
    }

    function readCachedAuthUser() {
        try {
            const raw = localStorage.getItem(AUTH_USER_CACHE_KEY);
            if (!raw) return null;
            const user = JSON.parse(raw);
            return user && user.id ? user : null;
        } catch (e) {
            return null;
        }
    }

    function cacheAuthUser(user) {
        try {
            if (user?.id) localStorage.setItem(AUTH_USER_CACHE_KEY, JSON.stringify(user));
            else localStorage.removeItem(AUTH_USER_CACHE_KEY);
        } catch (e) { /* ignore */ }
    }

    function hasStoredSessionHint() {
        return Boolean(getAuthToken() || readCachedAuthUser()?.id);
    }

    function setBootStatus(message) {
        const sub = document.getElementById('folioBootSub');
        if (sub && message) sub.textContent = message;
    }

    function showAuthLoading(title, subtitle) {
        const overlay = document.getElementById('authLoadingOverlay');
        const titleEl = document.getElementById('authLoadingTitle');
        const subEl = document.getElementById('authLoadingSub');
        if (titleEl && title) titleEl.textContent = title;
        if (subEl && subtitle) subEl.textContent = subtitle;
        // Keep only one auth surface visible — never stack loading on the sign-in sheet.
        signInModal?.classList.add('hidden');
        if (overlay) {
            overlay.classList.remove('hidden');
            overlay.setAttribute('aria-busy', 'true');
            overlay.setAttribute('aria-hidden', 'false');
        }
        document.body.style.overflow = 'hidden';
    }

    function hideAuthLoading(restoreSignIn = false) {
        const overlay = document.getElementById('authLoadingOverlay');
        if (overlay) {
            overlay.classList.add('hidden');
            overlay.setAttribute('aria-busy', 'false');
            overlay.setAttribute('aria-hidden', 'true');
        }
        if (restoreSignIn && !userId) {
            signInModal?.classList.remove('hidden');
            document.body.style.overflow = 'hidden';
            return;
        }
        if (signInModal?.classList.contains('hidden')) {
            document.body.style.overflow = '';
        }
    }

    function authHeaders(extra) {
        const headers = Object.assign({ 'Content-Type': 'application/json' }, extra || {});
        const token = getAuthToken();
        if (token) headers.Authorization = `Bearer ${token}`;
        return headers;
    }

    function applyAuthUser(user, token) {
        if (token) setAuthToken(token);
        userId = user?.id || null;
        window.userId = userId;
        isAdminUser = Boolean(user?.admin);
        if (user?.id) cacheAuthUser(user);
        updateHeaderAuth(user);
        updateAdminNavVisibility();
    }

    function clearAuthSession() {
        setAuthToken('');
        cacheAuthUser(null);
        userId = null;
        window.userId = null;
        isAdminUser = false;
        contactsData = [];
        updateRecentScans();
        updateHeaderAuth(null);
        closeAccountMenu();
        updateAdminNavVisibility();
        adminSelectedUserId = null;
        adminSelectedContactKey = null;
        adminContactsCache = [];
        adminUsersCache = [];
    }

    function updateAdminNavVisibility() {
        if (!adminTab) return;
        adminTab.classList.toggle('hidden', !isAdminUser);
        if (!isAdminUser) {
            adminTab.classList.remove('tab-active');
            adminContent?.classList.add('hidden');
            document.getElementById('adminDetail')?.classList.add('hidden');
        }
    }

    function accountLabel(user) {
        return (user?.username || user?.email || user?.name || 'Account').toString().trim() || 'Account';
    }

    function accountInitial(user) {
        const label = accountLabel(user);
        return label.charAt(0).toUpperCase() || 'F';
    }

    function updateHeaderAuth(user) {
        const signedIn = Boolean(user?.id || userId);
        const signInBtn = document.getElementById('headerSignInBtn');
        const menu = document.getElementById('accountMenu');
        const nameEl = document.getElementById('accountName');
        const avatarEl = document.getElementById('accountAvatar');
        const activeUser = user || readCachedAuthUser();

        if (signedIn && activeUser?.id) {
            signInBtn?.classList.add('hidden');
            menu?.classList.remove('hidden');
            if (nameEl) nameEl.textContent = accountLabel(activeUser);
            if (avatarEl) avatarEl.textContent = accountInitial(activeUser);
        } else {
            signInBtn?.classList.remove('hidden');
            menu?.classList.add('hidden');
            closeAccountMenu();
        }
    }

    function closeAccountMenu() {
        const btn = document.getElementById('accountMenuBtn');
        const panel = document.getElementById('accountMenuPanel');
        btn?.setAttribute('aria-expanded', 'false');
        panel?.classList.add('hidden');
    }

    function toggleAccountMenu() {
        const btn = document.getElementById('accountMenuBtn');
        const panel = document.getElementById('accountMenuPanel');
        if (!btn || !panel) return;
        const open = panel.classList.contains('hidden');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        panel.classList.toggle('hidden', !open);
    }

    async function fetchAuthMe(useBearer) {
        const headers = useBearer
            ? authHeaders()
            : { 'Content-Type': 'application/json' };
        return fetch(`${API_URL}/auth/me`, {
            headers,
            credentials: 'include',
        });
    }

    async function isAuthenticated() {
        if (authCheckPromise) return authCheckPromise;
        authCheckPromise = (async () => {
            try {
                let response = await fetchAuthMe(true);
                // Stale local Bearer can shadow a valid HttpOnly cookie — retry cookie-only.
                if (response.status === 401 && getAuthToken()) {
                    setAuthToken('');
                    response = await fetchAuthMe(false);
                }
                if (!response.ok) {
                    if (response.status === 401) clearAuthSession();
                    return false;
                }
                const data = await response.json();
                applyAuthUser(data.user, data.token);
                return Boolean(data.user?.id);
            } catch (err) {
                console.warn('Auth check failed', err);
                // Offline / cold-start: keep cached session so refresh doesn't force login.
                const cached = readCachedAuthUser();
                const token = getAuthToken();
                if (cached?.id && token) {
                    applyAuthUser(cached, token);
                    return true;
                }
                return Boolean(token);
            } finally {
                authCheckPromise = null;
            }
        })();
        return authCheckPromise;
    }

    function setSignInMode(isRegister) {
        signInIsRegister = Boolean(isRegister);
        if (signInTitle) signInTitle.textContent = signInIsRegister ? 'Create account' : 'Sign in';
        if (signInSubmitLabel) signInSubmitLabel.textContent = signInIsRegister ? 'Create account' : 'Continue';
        if (signInModeToggle) {
            signInModeToggle.textContent = signInIsRegister
                ? 'Already have an account? Sign in'
                : 'Need an account? Create one';
        }
        signInError?.classList.add('hidden');
    }

    function setSignInPreparing(preparing) {
        const busy = Boolean(preparing);
        signInPreparing?.classList.toggle('is-active', busy);
        signInPreparing?.setAttribute('aria-busy', busy ? 'true' : 'false');
        signInPreparing?.setAttribute('aria-hidden', busy ? 'false' : 'true');
        signInReady?.classList.toggle('is-building', busy);
        signInReady?.setAttribute('aria-hidden', busy ? 'true' : 'false');
        if (busy) signInError?.classList.add('hidden');
    }

    function waitForGoogleButton(timeoutMs = 4500) {
        return new Promise((resolve) => {
            if (!googleSignInBtn) {
                resolve(false);
                return;
            }
            const ready = () => Boolean(
                googleSignInBtn.querySelector('iframe, div[role="button"], span[role="button"]')
            );
            if (ready()) {
                resolve(true);
                return;
            }
            const observer = new MutationObserver(() => {
                if (ready()) {
                    observer.disconnect();
                    resolve(true);
                }
            });
            observer.observe(googleSignInBtn, { childList: true, subtree: true });
            window.setTimeout(() => {
                observer.disconnect();
                resolve(ready());
            }, timeoutMs);
        });
    }

    function showSignInModal() {
        setSignInMode(false);
        hideAuthLoading();
        setSignInPreparing(true);
        signInModal.classList.remove('hidden');
        signInError?.classList.add('hidden');
        setupGoogleSignIn()
            .catch(() => {})
            .finally(() => setSignInPreparing(false));
    }

    function hideSignInModal() {
        signInModal.classList.add('hidden');
        setSignInPreparing(false);
    }

    function finishAuthenticatedSession(user, token, toastMsg) {
        applyAuthUser(user, token);
        hideAuthLoading();
        hideSignInModal();
        switchToTab('scan');
        loadContacts().catch((error) => {
            console.error('Error loading contacts in background:', error);
            showToast('Error loading contacts after sign in', 'error');
        });
        if (toastMsg) showToast(toastMsg, 'success');
    }

    function loadGoogleIdentityScript() {
        if (window.google?.accounts?.id) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const existing = document.querySelector('script[data-folio-gsi="1"]');
            if (existing) {
                existing.addEventListener('load', () => resolve(), { once: true });
                existing.addEventListener('error', () => reject(new Error('Failed to load Google')), { once: true });
                return;
            }
            const script = document.createElement('script');
            script.src = 'https://accounts.google.com/gsi/client';
            script.async = true;
            script.dataset.folioGsi = '1';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('Failed to load Google'));
            document.head.appendChild(script);
        });
    }

    function showSignInError(message) {
        if (!signInError) return;
        signInError.textContent = message;
        signInError.classList.remove('hidden');
    }

    async function completeGoogleSignIn(payload) {
        showAuthLoading('Signing you in…', 'Connecting your Google account. This can take a few seconds.');
        try {
            const response = await fetch(`${API_URL}/auth/google`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify(payload),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(data.error || 'Google sign-in failed');
            }
            finishAuthenticatedSession(data.user, data.token, 'Signed in with Google');
        } catch (error) {
            hideAuthLoading(true);
            throw error;
        }
    }

    async function setupGoogleSignIn() {
        if (googleSignInSetupPromise) return googleSignInSetupPromise;
        googleSignInSetupPromise = (async () => {
            if (!googleSignInWrap || !googleSignInBtn) return false;
            let response = await fetch(`${API_URL}/auth/config`);
            if (response.status === 404) {
                response = await fetch('/auth/config');
            }
            const config = await response.json().catch(() => ({}));
            const clientId = (config.googleClientId || '').trim();
            if (!clientId) {
                googleSignInWrap.classList.add('hidden');
                return false;
            }
            await loadGoogleIdentityScript();
            if (!window.google?.accounts?.id) {
                throw new Error('Google sign-in is unavailable');
            }
            const originHint = document.getElementById('googleOriginHint');
            if (originHint) originHint.textContent = window.location.origin;
            // Measure against the sheet while the preparing loader is visible.
            const control = googleSignInWrap.querySelector('.google-sign-in__control');
            const sheet = signInModal?.querySelector('.sheet-body');
            const width = Math.max(240, Math.round(control?.clientWidth || sheet?.clientWidth || googleSignInWrap.clientWidth || 320));
            window.google.accounts.id.initialize({
                client_id: clientId,
                auto_select: false,
                cancel_on_tap_outside: true,
                use_fedcm_for_prompt: false,
                callback: async (tokenResponse) => {
                    const credential = tokenResponse && tokenResponse.credential;
                    if (!credential) {
                        hideAuthLoading(true);
                        document.getElementById('googleSignInHint')?.classList.remove('hidden');
                        showSignInError(
                            'Google blocked this site (origin_mismatch). Add this URL under Authorized JavaScript origins in Google Cloud Console, then try again.'
                        );
                        return;
                    }
                    try {
                        await completeGoogleSignIn({ credential });
                    } catch (error) {
                        console.error('Google sign-in error', error);
                        hideAuthLoading(true);
                        showSignInError(error.message || 'Google sign-in failed');
                    }
                },
            });
            googleSignInBtn.replaceChildren();
            // Keep wrap in DOM but visually ready before reveal so the form never jumps.
            googleSignInWrap.classList.remove('hidden');
            window.google.accounts.id.renderButton(googleSignInBtn, {
                type: 'standard',
                theme: 'filled_black',
                size: 'large',
                text: 'continue_with',
                shape: 'rectangular',
                width,
                logo_alignment: 'left',
            });
            const painted = await waitForGoogleButton();
            return painted;
        })().catch((error) => {
            console.warn('Google sign-in unavailable', error);
            googleSignInSetupPromise = null;
            googleSignInWrap?.classList.add('hidden');
            return false;
        });
        return googleSignInSetupPromise;
    }

    function setNavCurrent(activeBtn) {
        [scanTab, contactsTab, networkTab, referralsTab, adminTab, chatButton].forEach((t) => {
            if (!t) return;
            if (t === activeBtn) t.setAttribute('aria-current', 'page');
            else t.removeAttribute('aria-current');
        });
    }

    function pulseNavIcon(button) {
        if (!button || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        button.classList.remove('nav-tap');
        // Force reflow so the animation can restart on repeated clicks
        void button.offsetWidth;
        button.classList.add('nav-tap');
        const icon = button.querySelector('.pill-nav__icon');
        if (icon) {
            icon.classList.remove('nav-icon-bounce');
            void icon.offsetWidth;
            icon.classList.add('nav-icon-bounce');
        }
        window.clearTimeout(button._navTapTimer);
        button._navTapTimer = window.setTimeout(() => {
            button.classList.remove('nav-tap');
            if (icon) icon.classList.remove('nav-icon-bounce');
        }, 700);
    }

    // Tab Switching with Authentication
    async function switchToTab(tab) {
        // Trust in-memory session; only hit the network when we have no user yet.
        const authenticated = userId ? true : await isAuthenticated();
        if (authenticated) {
            hideChat();
            closeContactDetail();
            document.body.classList.remove('is-public-card');
            // First, update UI immediately to show the selected tab content
            [scanTab, contactsTab, networkTab, referralsTab, adminTab].forEach(t => t?.classList.remove('tab-active'));
            myCardBtn?.classList.remove('is-active');
            [scanContent, contactsContent, networkContent, referralsContent, adminContent, myCardContent, publicCardContent].forEach(c => {
                if (!c) return;
                c.classList.add('hidden');
                c.classList.remove('fade-in');
            });
            
            // Show the selected tab content immediately
            if (tab === 'scan') {
                scanTab.classList.add('tab-active');
                pulseNavIcon(scanTab);
                setNavCurrent(scanTab);
                scanContent.classList.remove('hidden');
                scanContent.classList.add('fade-in');
                
                // Show a loading placeholder if needed
                if (thumbnailGallery && thumbnailGallery.children.length === 0) {
                    thumbnailGallery.innerHTML = '';
                }
            } else if (tab === 'contacts') {
                contactsTab.classList.add('tab-active');
                pulseNavIcon(contactsTab);
                setNavCurrent(contactsTab);
                contactsContent.classList.remove('hidden');
                contactsContent.classList.add('fade-in');
                
                // Show loading state if no contacts are loaded yet
                if (contactsData.length === 0) {
                    showContactsLoading(
                        'Restoring your cards…',
                        'Fetching saved contacts from your account.'
                    );
                } else {
                    // Apply current filters to existing data
                    filterAndSortContacts();
                }
            } else if (tab === 'network') {
                networkTab.classList.add('tab-active');
                pulseNavIcon(networkTab);
                setNavCurrent(networkTab);
                networkContent.classList.remove('hidden');
                networkContent.classList.add('fade-in');
                
                updateNetworkAssistantCopy();
                if (contactsData.length > 0) {
                    updateNetworkAnalytics();
                } else {
                    const lead = document.getElementById('networkLead');
                    if (lead) lead.textContent = 'Loading your cards…';
                }
                networkChatInput?.focus();
                requestAnimationFrame(() => {
                    fitNetworkAssistant();
                    requestAnimationFrame(fitNetworkAssistant);
                });
            } else if (tab === 'referrals') {
                referralsTab?.classList.add('tab-active');
                pulseNavIcon(referralsTab);
                setNavCurrent(referralsTab);
                if (referralsContent) {
                    referralsContent.classList.remove('hidden');
                    referralsContent.classList.add('fade-in');
                }
                loadReferralsBoard(referralsPane === 'given' ? 'given' : 'received');
            } else if (tab === 'admin') {
                if (!isAdminUser) {
                    showToast('Admin access required', 'error');
                    switchToTab('scan');
                    return;
                }
                adminTab?.classList.add('tab-active');
                pulseNavIcon(adminTab);
                setNavCurrent(adminTab);
                if (adminContent) {
                    adminContent.classList.remove('hidden');
                    adminContent.classList.add('fade-in');
                }
                loadAdminDashboard();
            } else if (tab === 'mycard') {
                myCardBtn?.classList.add('is-active');
                setNavCurrent(null);
                if (myCardContent) {
                    myCardContent.classList.remove('hidden');
                    myCardContent.classList.add('fade-in');
                }
                if (typeof hydrateMyCardStudio === 'function') hydrateMyCardStudio();
            }
            
            // Then, load data asynchronously if needed
            if (contactsData.length === 0) {
                // Start loading contacts in the background
                loadContacts().then(() => {
                    // After contacts are loaded, update the current tab's content
                    if (tab === 'contacts') {
                        filterAndSortContacts();
                    } else if (tab === 'network') {
                        updateNetworkAnalytics();
                    }
                }).catch(error => {
                    console.error('Error loading contacts:', error);
                    // Show error state in the current tab
                    if (tab === 'contacts' && contactsList) {
                        contactsList.innerHTML = '<div class="text-center py-8 text-red-600"><p>Failed to load contacts. Please try again.</p></div>';
                    } else if (tab === 'network') {
                        const lead = document.getElementById('networkLead');
                        if (lead) lead.textContent = 'Failed to load network data. Please try again.';
                    }
                });
            }
        } else {
            showSignInModal();
        }
    }

    // Event Listeners for Tabs
    scanTab.addEventListener('click', () => switchToTab('scan'));
    contactsTab.addEventListener('click', () => switchToTab('contacts'));
    networkTab.addEventListener('click', () => switchToTab('network'));
    referralsTab?.addEventListener('click', () => switchToTab('referrals'));
    adminTab?.addEventListener('click', () => switchToTab('admin'));
    goToContacts.addEventListener('click', (e) => {
        e.preventDefault();
        switchToTab('contacts');
    });

    // Search and Sort Functionality
    searchContacts.addEventListener('input', () => {
        filterAndSortContacts();
    });

    filterByIndustry.addEventListener('change', () => {
        filterAndSortContacts();
    });

    if (filterByTag) {
        filterByTag.addEventListener('change', () => {
            filterAndSortContacts();
        });
    }

    if (filterFollowUp) {
        filterFollowUp.addEventListener('change', () => {
            filterAndSortContacts();
        });
    }

    sortContacts.addEventListener('change', () => {
        filterAndSortContacts();
    });

    function updateTagFilterOptions() {
        if (!filterByTag) return;
        const uniqueTags = new Set();
        contactsData.forEach((c) => {
            (Array.isArray(c.tags) ? c.tags : parseTagsInput(c.tags)).forEach((tag) => uniqueTags.add(tag));
        });
        const currentValue = filterByTag.value;
        while (filterByTag.options.length > 1) {
            filterByTag.remove(1);
        }
        Array.from(uniqueTags).sort((a, b) => a.localeCompare(b)).forEach((tag) => {
            const option = document.createElement('option');
            option.value = tag;
            option.textContent = tag;
            filterByTag.appendChild(option);
        });
        if (currentValue && uniqueTags.has(currentValue)) {
            filterByTag.value = currentValue;
        }
    }

    function updateFollowUpHint() {
        if (!followUpHint) return;
        const overdueCount = contactsData.filter((c) => getFollowUpStatus(c.followUpDate) === 'overdue').length;
        if (overdueCount > 0) {
            followUpHint.textContent = `${overdueCount} follow-up${overdueCount === 1 ? '' : 's'} overdue`;
            followUpHint.classList.remove('hidden');
        } else {
            followUpHint.textContent = '';
            followUpHint.classList.add('hidden');
        }
    }

    function filterAndSortContacts() {
        if (!contactsData || !Array.isArray(contactsData)) {
            console.error('No valid contacts data available for filtering/sorting');
            updateRecentScans();
            return;
        }

        const searchTerm = searchContacts.value.toLowerCase();
        const sortValue = sortContacts.value;
        const selectedIndustry = filterByIndustry.value;
        const selectedTag = filterByTag ? filterByTag.value : '';
        const selectedFollowUp = filterFollowUp ? filterFollowUp.value : '';
        
        // Filter contacts based on search term and industry using the locally stored contactsData
        let filteredContacts = contactsData.filter(contact => {
            // Check if contact has all required fields
            if (!contact) return false;
            
            // Check industry filter
            if (selectedIndustry && contact.industry !== selectedIndustry) {
                return false;
            }

            const tags = Array.isArray(contact.tags) ? contact.tags : parseTagsInput(contact.tags);
            if (selectedTag && !tags.includes(selectedTag)) {
                return false;
            }

            if (selectedFollowUp) {
                const status = getFollowUpStatus(contact.followUpDate);
                if (selectedFollowUp === 'hasReminder' && !contact.followUpDate) return false;
                if (selectedFollowUp === 'overdue' && status !== 'overdue') return false;
                if (selectedFollowUp === 'dueSoon' && status !== 'dueSoon') return false;
            }
            
            // Search across all text fields
            const tagHaystack = tags.join(' ').toLowerCase();
            return (
                (contact.name && contact.name.toLowerCase().includes(searchTerm)) ||
                (contact.company && contact.company.toLowerCase().includes(searchTerm)) ||
                (contact.title && contact.title.toLowerCase().includes(searchTerm)) ||
                (contact.email && contact.email.toLowerCase().includes(searchTerm)) ||
                (contact.phone && contact.phone.toLowerCase().includes(searchTerm)) ||
                (contact.address && contact.address.toLowerCase().includes(searchTerm)) ||
                (contact.website && contact.website.toLowerCase().includes(searchTerm)) ||
                (contact.industry && contact.industry.toLowerCase().includes(searchTerm)) ||
                (contact.notes && contact.notes.toLowerCase().includes(searchTerm)) ||
                tagHaystack.includes(searchTerm)
            );
        });
        
        // Sort filtered contacts
        filteredContacts.sort((a, b) => {
            switch (sortValue) {
                case 'nameAsc':
                    return (a.name || '').localeCompare(b.name || '');
                case 'nameDesc':
                    return (b.name || '').localeCompare(a.name || '');
                case 'companyAsc':
                    return (a.company || '').localeCompare(b.company || '');
                case 'companyDesc':
                    return (b.company || '').localeCompare(a.company || '');
                case 'dateDesc':
                    return new Date(b.dateAdded || 0) - new Date(a.dateAdded || 0);
                case 'dateAsc':
                    return new Date(a.dateAdded || 0) - new Date(b.dateAdded || 0);
                default:
                    return 0;
            }
        });

        updateFollowUpHint();
        
        // Update the UI with filtered and sorted contacts
        updateContactsList(filteredContacts);
        updateRecentScans();
    }

    // Helper function to escape HTML special characters
    function escapeHtml(unsafe) {
        if (unsafe === null || unsafe === undefined) return '';
        return unsafe
            .toString()
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#039;");
    }

    function normalizeSavedCard(contact) {
        if (!contact) return contact;
        scrubSideLabelsFromContact(contact);
        const front = contact.frontImage || contact.originalImageUrl || contact.cachedImageUrl || contact.imageUrl || '';
        const back = contact.backImage || contact.originalBackImageUrl || contact.backImageUrl || '';
        contact.frontImage = front;
        contact.backImage = back;
        contact.originalImageUrl = contact.originalImageUrl || front;
        contact.originalBackImageUrl = contact.originalBackImageUrl || back;
        contact.jobTitle = contact.jobTitle || contact.title || '';
        contact.title = contact.title || contact.jobTitle || '';
        contact.createdAt = contact.createdAt || contact.dateAdded || '';
        contact.dateAdded = contact.dateAdded || contact.createdAt || '';
        contact.updatedAt = contact.updatedAt || '';
        return contact;
    }

    function cardPreviewSrc(contact) {
        return contact.cachedImageUrl || contact.frontImage || contact.originalImageUrl || contact.imageUrl || '';
    }

    function resolveChatMatch(match) {
        const cardId = String(match?.cardId || '').trim();
        if (!cardId) return null;
        const saved = contactsData.find((contact) => contact.cardId === cardId);
        return normalizeSavedCard({ ...(match || {}), ...(saved || {}), cardId });
    }

    function renderChatMatches(matches) {
        const grid = document.createElement('div');
        grid.className = 'chat-matches';
        (matches || []).forEach((raw) => {
            const contact = resolveChatMatch(raw);
            if (!contact) return;
            const preview = cardPreviewSrc(contact);
            const role = [contact.title, contact.company].filter(Boolean).join(' · ');
            const initial = (contact.name || contact.company || 'C').trim().charAt(0).toUpperCase();
            const card = document.createElement('article');
            card.className = 'saved-card';
            card.dataset.cardId = contact.cardId;
            card.setAttribute('role', 'button');
            card.tabIndex = 0;
            card.innerHTML = `
                <div class="saved-card__preview${preview ? ' is-loading' : ''}">
                    ${preview
                        ? `<span class="media-loader" aria-hidden="true"></span><img src="${preview}" alt="" loading="lazy">`
                        : `<div class="saved-card__preview-fallback">${escapeHtml(initial)}</div>`}
                </div>
                <div class="saved-card__body">
                    <div class="saved-card__row">
                        <div>
                            <h3>${escapeHtml(contact.name || 'Unnamed contact')}</h3>
                            ${role ? `<p class="saved-card__meta">${escapeHtml(role)}</p>` : ''}
                        </div>
                    </div>
                </div>
            `;
            const open = () => {
                const latest = contactsData.find((item) => item.cardId === contact.cardId) || contact;
                hideChat();
                openContactDetail(latest);
            };
            card.addEventListener('click', open);
            card.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    open();
                }
            });
            const actions = document.createElement('div');
            actions.className = 'chat-matches__actions';
            const referBtn = document.createElement('button');
            referBtn.type = 'button';
            referBtn.className = 'chip-btn';
            referBtn.textContent = 'Refer';
            referBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                hideChat();
                openReferModal(contact);
            });
            actions.appendChild(referBtn);
            card.querySelector('.saved-card__body')?.appendChild(actions);
            const img = card.querySelector('.saved-card__preview.is-loading img');
            if (img) {
                const frame = img.parentElement;
                const finish = () => frame?.classList.remove('is-loading');
                img.addEventListener('load', finish, { once: true });
                img.addEventListener('error', finish, { once: true });
                if (img.complete) finish();
            }
            grid.appendChild(card);
        });
        return grid;
    }

    function formatSavedAgo(iso) {
        if (!iso) return '';
        const then = new Date(iso).getTime();
        if (!Number.isFinite(then)) return '';
        const days = Math.round((Date.now() - then) / 86400000);
        if (days <= 0) return 'Saved today';
        if (days === 1) return 'Saved yesterday';
        if (days < 21) return `Saved ${days} days ago`;
        return `Saved ${new Date(iso).toLocaleDateString()}`;
    }

    function updateRecentScans() {
        const section = document.getElementById('recentScans');
        const grid = document.getElementById('recentScansGrid');
        if (!section || !grid) return;

        const recent = [...(contactsData || [])]
            .filter((c) => c && c.cardId)
            .sort((a, b) => {
                const ta = new Date(a.createdAt || a.dateAdded || 0).getTime() || 0;
                const tb = new Date(b.createdAt || b.dateAdded || 0).getTime() || 0;
                return tb - ta;
            })
            .slice(0, 2)
            .map((raw) => normalizeSavedCard({ ...raw }));

        if (recent.length === 0) {
            section.classList.add('hidden');
            grid.innerHTML = '';
            return;
        }

        section.classList.remove('hidden');
        grid.innerHTML = recent.map((contact) => {
            const preview = cardPreviewSrc(contact);
            const initial = (contact.name || contact.company || 'C').trim().charAt(0).toUpperCase();
            const when = formatSavedAgo(contact.createdAt || contact.dateAdded) || 'Saved recently';
            return `
                <button type="button" class="recent-card" data-card-id="${escapeHtml(contact.cardId)}" aria-label="Open ${escapeHtml(contact.name || 'saved card')}">
                    <div class="recent-card__preview">
                        ${preview
                            ? `<img src="${preview}" alt="" loading="lazy">`
                            : `<div class="recent-card__fallback">${escapeHtml(initial)}</div>`}
                    </div>
                    <div class="recent-card__body">
                        <p class="recent-card__name">${escapeHtml(contact.name || 'Unnamed contact')}</p>
                        <p class="recent-card__when">${escapeHtml(when)}</p>
                    </div>
                </button>
            `;
        }).join('');

        grid.querySelectorAll('.recent-card').forEach((card) => {
            card.addEventListener('click', () => {
                const contact = contactsData.find((c) => c.cardId === card.dataset.cardId);
                if (contact) openContactDetail(contact);
            });
        });
    }

    function showContactsLoading(title, subtitle) {
        const titleEl = contactsLoading?.querySelector('.contacts-loading__title');
        const subEl = contactsLoading?.querySelector('.contacts-loading__sub');
        if (titleEl && title) titleEl.textContent = title;
        if (subEl && subtitle) subEl.textContent = subtitle;
        contactsLoading?.classList.remove('hidden');
        noContacts?.classList.add('hidden');
        if (contactsList && contactsData.length === 0) {
            contactsList.innerHTML = '';
        }
    }

    function hideContactsLoading() {
        contactsLoading?.classList.add('hidden');
    }

    function updateContactsList(contacts) {
        if (!contactsList) return;

        if (isLoadingContacts && contacts.length === 0) {
            contactsList.innerHTML = '';
            noContacts?.classList.add('hidden');
            contactsLoading?.classList.remove('hidden');
            return;
        }

        hideContactsLoading();

        if (contacts.length === 0) {
            contactsList.innerHTML = '';
            noContacts.classList.remove('hidden');
            return;
        }

        noContacts.classList.add('hidden');
        contactsList.innerHTML = contacts.map((raw) => {
            const contact = normalizeSavedCard({ ...raw });
            const preview = cardPreviewSrc(contact);
            const role = [contact.title, contact.company].filter(Boolean).join(' · ');
            const initial = (contact.name || contact.company || 'C').trim().charAt(0).toUpperCase();
            return `
                <article class="saved-card" data-card-id="${contact.cardId}" role="button" tabindex="0">
                    <div class="saved-card__preview${preview ? ' is-loading' : ''}">
                        ${preview
                            ? `<span class="media-loader" aria-hidden="true"></span><img src="${preview}" alt="" loading="lazy">`
                            : `<div class="saved-card__preview-fallback">${escapeHtml(initial)}</div>`}
                    </div>
                    <div class="saved-card__body">
                        <div class="saved-card__row">
                            <div>
                                <h3>${escapeHtml(contact.name || 'Unnamed contact')}</h3>
                                ${role ? `<p class="saved-card__meta">${escapeHtml(role)}</p>` : ''}
                                <p class="saved-card__when">${escapeHtml(formatSavedAgo(contact.createdAt || contact.dateAdded))}${(contact.sides > 1 || contact.backImage) ? ' · Front & back' : ''}</p>
                            </div>
                            <button type="button" class="saved-card__menu" data-edit="${contact.cardId}" aria-label="Edit card">•••</button>
                        </div>
                    </div>
                </article>
            `;
        }).join('');

        contactsList.querySelectorAll('.saved-card__preview.is-loading img').forEach((img) => {
            const frame = img.parentElement;
            const finish = () => frame?.classList.remove('is-loading');
            img.addEventListener('load', finish, { once: true });
            img.addEventListener('error', finish, { once: true });
            if (img.complete) finish();
        });
        contactsList.querySelectorAll('.saved-card').forEach((card) => {
            const open = () => {
                const contact = contactsData.find((c) => c.cardId === card.dataset.cardId);
                if (contact) openContactDetail(contact);
            };
            card.addEventListener('click', open);
            card.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    open();
                }
            });
        });
        contactsList.querySelectorAll('.saved-card__menu').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const contact = contactsData.find((c) => c.cardId === btn.dataset.edit);
                if (contact) showEditContactModal(contact);
            });
        });
    }

    let pendingReviewContact = null;
    let activeDetailContact = null;
    let detailShowingBack = false;
    let closingDetailFromPop = false;

    function closeScanReview() {
        const review = document.getElementById('scanReview');
        if (!review) return;
        review.classList.add('hidden');
        review.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('scan-review-open');
        pendingReviewContact = null;
    }

    function openScanReview(contact) {
        const review = document.getElementById('scanReview');
        if (!review || !contact) return;
        pendingReviewContact = normalizeSavedCard(contact);
        const front = pendingReviewContact.frontImage || pendingReviewContact.originalImageUrl || '';
        const back = pendingReviewContact.backImage || pendingReviewContact.originalBackImageUrl || '';
        const frontImg = document.getElementById('scanReviewFront');
        const backImg = document.getElementById('scanReviewBack');
        const backWrap = document.getElementById('scanReviewBackWrap');
        if (frontImg) frontImg.src = front;
        if (back) {
            if (backImg) backImg.src = back;
            backWrap?.classList.remove('hidden');
        } else {
            backWrap?.classList.add('hidden');
        }
        const status = document.getElementById('scanReviewStatus');
        if (status) {
            status.textContent = pendingReviewContact.name
                ? 'Review the cropped card, then save it to your network.'
                : 'We could not read every field. Edit the details before saving.';
        }
        const fields = document.getElementById('scanReviewFields');
        if (fields) fields.innerHTML = renderDetailSections(pendingReviewContact);
        review.classList.remove('hidden');
        review.setAttribute('aria-hidden', 'false');
        document.body.classList.add('scan-review-open');
    }

    document.getElementById('scanReviewClose')?.addEventListener('click', () => {
        closeScanReview();
        switchToTab('contacts');
    });
    document.getElementById('scanReviewEdit')?.addEventListener('click', () => {
        if (pendingReviewContact) showEditContactModal(pendingReviewContact);
    });
    document.getElementById('scanReviewSave')?.addEventListener('click', () => {
        closeScanReview();
        switchToTab('contacts');
        showToast('Card saved', 'success');
    });

    function closeContactDetail(fromPop) {
        const view = document.getElementById('contactDetailView');
        if (!view) return;
        closeCardPhotoLightbox();
        view.classList.add('hidden');
        view.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('contact-detail-open');
        activeDetailContact = null;
        detailShowingBack = false;
        document.getElementById('contactDetailFlipCard')?.classList.remove('is-flipped');
        if (!fromPop && history.state && history.state.folioCard) {
            closingDetailFromPop = true;
            history.back();
        }
    }

    function iconMarkup(name) {
        const icons = {
            phone: '<path d="M6 4h3l1.5 4-2 1.5a12 12 0 006 6L16.5 14l4 1.5V19a2 2 0 01-2 2A15 15 0 014 6a2 2 0 012-2z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>',
            mail: '<path d="M4 6h16v12H4V6zm0 0l8 7 8-7" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>',
            web: '<path d="M12 3a9 9 0 100 18 9 9 0 000-18zm0 0c2.5 2.4 4 5.6 4 9s-1.5 6.6-4 9c-2.5-2.4-4-5.6-4-9s1.5-6.6 4-9zM3 12h18" stroke="currentColor" stroke-width="1.7"/>',
            pin: '<path d="M12 21s7-6.1 7-11a7 7 0 10-14 0c0 4.9 7 11 7 11z" stroke="currentColor" stroke-width="1.7"/><circle cx="12" cy="10" r="2.2" stroke="currentColor" stroke-width="1.7"/>',
            note: '<path d="M7 5h10v14H7zM9 9h6M9 13h4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
        };
        return `<svg viewBox="0 0 24 24" fill="none" width="18" height="18">${icons[name] || ''}</svg>`;
    }

    async function vcardForContact(contact) {
        // Always build from the (possibly edited) payload so Save-to-Phone edits are included.
        if (contact && (contact._phoneSaveDraft || !contact.cardId)) {
            return buildVCard(contact);
        }
        try {
            const response = await fetch(`${API_URL}/vcard/${contact.cardId}?userId=${encodeURIComponent(userId)}`, {
                headers: authHeaders(),
                credentials: 'include',
            });
            if (response.ok) return await response.text();
        } catch (e) { /* local */ }
        return buildVCard(contact);
    }

    function isAndroidDeviceUa() {
        return /Android/i.test(navigator.userAgent || '');
    }

    function isIosDeviceUa() {
        return /iPhone|iPad|iPod/i.test(navigator.userAgent || '')
            || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    }

    function androidInsertContactIntent(contact) {
        // Chrome Android intent format (must use intent://host/#Intent;...;end)
        // See: https://developer.chrome.com/docs/android/intents
        const extras = [];
        const add = (key, value) => {
            const text = String(value || '').trim();
            if (!text) return;
            extras.push(`S.${key}=${encodeURIComponent(text)}`);
        };
        add('name', contact.name);
        add('phone', firstPhoneNumber(contact.phone) || phoneNumbers(contact.phone)[0] || '');
        add('email', contact.email);
        add('company', contact.company);
        add('job_title', contact.title);
        add('postal', contact.address);

        const extraStr = extras.length ? `${extras.join(';')};` : '';
        return [
            // Preferred: RawContacts insert (opens native Add Contact form)
            `intent://vnd.android.cursor.dir/raw_contact/#Intent;action=android.intent.action.INSERT;${extraStr}end`,
            // Fallback MIME host
            `intent://vnd.android.cursor.dir/contact/#Intent;action=android.intent.action.INSERT;type=vnd.android.cursor.dir/contact;${extraStr}end`,
        ];
    }

    function rememberPhoneSaveReturn(contact) {
        try {
            const cardId = contact?.cardId || phoneSaveSourceContact?.cardId || activeDetailContact?.cardId;
            if (!cardId) return;
            sessionStorage.setItem('folio_phone_save_return', JSON.stringify({
                cardId,
                at: Date.now(),
            }));
        } catch (e) { /* ignore */ }
    }

    function peekPhoneSaveReturn() {
        try {
            const raw = sessionStorage.getItem('folio_phone_save_return');
            if (!raw) return null;
            const data = JSON.parse(raw);
            if (!data?.cardId || Date.now() - (data.at || 0) > 30 * 60 * 1000) {
                sessionStorage.removeItem('folio_phone_save_return');
                return null;
            }
            return data;
        } catch (e) {
            return null;
        }
    }

    function clearPhoneSaveReturn() {
        try { sessionStorage.removeItem('folio_phone_save_return'); } catch (e) { /* ignore */ }
    }

    async function restoreContactAfterPhoneSave() {
        const data = peekPhoneSaveReturn();
        if (!data?.cardId) return false;
        clearPhoneSaveReturn();
        closeSaveToPhoneModal();
        try {
            if (typeof switchToTab === 'function') await switchToTab('contacts');
        } catch (e) { /* ignore */ }
        const contact = contactsData.find((c) => c.cardId === data.cardId);
        if (contact) {
            openContactDetail(contact);
            return true;
        }
        return false;
    }

    function launchAndroidUrl(url) {
        // Use a hidden iframe so Chrome does NOT navigate this tab away from the card page.
        const iframe = document.createElement('iframe');
        iframe.setAttribute('aria-hidden', 'true');
        iframe.tabIndex = -1;
        iframe.style.cssText = 'position:fixed;width:0;height:0;opacity:0;pointer-events:none;border:0;left:0;top:0;';
        document.body.appendChild(iframe);
        try {
            iframe.src = url;
        } catch (err) {
            console.warn('iframe intent failed', err);
        }
        setTimeout(() => {
            try { iframe.remove(); } catch (e) { /* ignore */ }
        }, 2500);

        // Also poke via a link that does not replace this document (no target=_self navigation).
        try {
            const link = document.createElement('a');
            link.href = url;
            link.rel = 'noopener';
            link.target = '_blank';
            link.style.display = 'none';
            document.body.appendChild(link);
            link.click();
            link.remove();
        } catch (err) {
            console.warn('anchor intent failed', err);
        }
    }

    async function openVCardInContactsApp(vcardContent, filename) {
        const blob = new Blob([vcardContent], { type: 'text/vcard;charset=utf-8' });
        const url = URL.createObjectURL(blob);

        // Android: never navigate this tab — share sheet keeps you on the card page.
        if (isAndroidDeviceUa() || !isIosDeviceUa()) {
            try {
                const file = new File([blob], filename, { type: 'text/vcard' });
                if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
                    await navigator.share({
                        files: [file],
                        title: filename.replace(/\.vcf$/i, '') || 'Contact',
                        text: 'Save this contact',
                    });
                    URL.revokeObjectURL(url);
                    return 'shared';
                }
            } catch (err) {
                if (err && err.name === 'AbortError') {
                    URL.revokeObjectURL(url);
                    return 'aborted';
                }
            }
            URL.revokeObjectURL(url);
            return 'failed';
        }

        // iOS: opening the vCard leaves the page — remember card so we can restore on return.
        rememberPhoneSaveReturn(activeDetailContact || phoneSaveSourceContact);
        ignoreDetailPopUntil = Date.now() + 8000;
        window.location.href = url;
        setTimeout(() => URL.revokeObjectURL(url), 20000);
        return 'opened';
    }

    async function saveContactToDevice(contact) {
        const filename = `${(contact.name || 'contact').replace(/[^\w.-]+/g, '_') || 'contact'}.vcf`;
        const vcardContent = buildVCard(contact);

        rememberPhoneSaveReturn(contact);
        ignoreDetailPopUntil = Date.now() + 8000;

        // Android: fire Chrome intent without navigating away from card detail.
        if (isAndroidDeviceUa()) {
            const intents = androidInsertContactIntent(contact);
            try {
                launchAndroidUrl(intents[0]);
                return 'opened';
            } catch (err) {
                console.warn('Android insert intent failed', err);
                try {
                    launchAndroidUrl(intents[1]);
                    return 'opened';
                } catch (err2) {
                    console.warn('Android fallback intent failed', err2);
                }
                return openVCardInContactsApp(vcardContent, filename);
            }
        }

        if (isIosDeviceUa()) {
            return openVCardInContactsApp(vcardContent, filename);
        }

        const blob = new Blob([vcardContent], { type: 'text/vcard;charset=utf-8' });
        downloadBlob(blob, filename);
        clearPhoneSaveReturn();
        return 'downloaded';
    }

    async function shareContactToAndroidContacts(contact) {
        const filename = `${(contact.name || 'contact').replace(/[^\w.-]+/g, '_') || 'contact'}.vcf`;
        rememberPhoneSaveReturn(contact);
        ignoreDetailPopUntil = Date.now() + 8000;
        return openVCardInContactsApp(buildVCard(contact), filename);
    }

    function openSaveToPhoneModal(contact) {
        phoneSaveSourceContact = contact;
        const modal = document.getElementById('saveToPhoneModal');
        if (!modal) return;

        // Keep the card detail page open underneath — never dismiss it for this sheet.
        if (contact?.cardId) {
            activeDetailContact = contact;
            const view = document.getElementById('contactDetailView');
            if (view?.classList.contains('hidden')) {
                openContactDetail(contact);
            } else {
                document.body.classList.add('contact-detail-open');
                view?.setAttribute('aria-hidden', 'false');
            }
        }

        document.getElementById('savePhoneName').value = contact.name || '';
        document.getElementById('savePhoneNumber').value = phoneNumbers(contact.phone)[0] || contact.phone || '';
        document.getElementById('savePhoneEmail').value = contact.email || '';
        document.getElementById('savePhoneTitle').value = contact.title || '';
        document.getElementById('savePhoneCompany').value = contact.company || '';
        document.getElementById('savePhoneAddress').value = contact.address || '';
        const hint = document.getElementById('saveToPhoneHint');
        const fallbackBtn = document.getElementById('saveToPhoneShareFallback');
        if (fallbackBtn) {
            fallbackBtn.classList.toggle('hidden', !(isAndroidDeviceUa() || isIosDeviceUa()));
        }
        if (hint) {
            hint.textContent = isAndroidDeviceUa()
                ? 'Opens Android Add Contact with these details. If nothing opens, use “Share to Contacts” and pick Contacts.'
                : isIosDeviceUa()
                    ? 'This opens Add Contact on your iPhone with these details filled in.'
                    : 'On desktop this downloads a contact file you can import.';
        }
        modal.classList.remove('hidden');
        document.body.classList.add('save-to-phone-open');
        document.body.style.overflow = 'hidden';
        // Delay focus so iOS doesn’t scroll the collection page underneath.
        window.setTimeout(() => {
            document.getElementById('savePhoneName')?.focus({ preventScroll: true });
        }, 50);
    }

    function closeSaveToPhoneModal() {
        document.getElementById('saveToPhoneModal')?.classList.add('hidden');
        phoneSaveSourceContact = null;
        document.body.classList.remove('save-to-phone-open');
        // Keep overflow locked if card detail is still open.
        if (document.body.classList.contains('contact-detail-open')) {
            document.body.style.overflow = 'hidden';
        } else {
            document.body.style.overflow = '';
        }
    }

    function readSaveToPhoneDraft() {
        return {
            ...(phoneSaveSourceContact || {}),
            name: document.getElementById('savePhoneName')?.value.trim() || '',
            phone: document.getElementById('savePhoneNumber')?.value.trim() || '',
            email: document.getElementById('savePhoneEmail')?.value.trim() || '',
            title: document.getElementById('savePhoneTitle')?.value.trim() || '',
            company: document.getElementById('savePhoneCompany')?.value.trim() || '',
            address: document.getElementById('savePhoneAddress')?.value.trim() || '',
            _phoneSaveDraft: true,
        };
    }

    function renderDetailSections(contact) {
        const blocks = [];
        const contactRows = [
            contact.phone ? `<a class="detail-row" href="tel:${escapeHtml(firstPhoneNumber(contact.phone))}"><span>${iconMarkup('phone')}</span><strong>${escapeHtml(contact.phone)}</strong></a>` : '',
            contact.email ? `<a class="detail-row" href="mailto:${escapeHtml(contact.email)}"><span>${iconMarkup('mail')}</span><strong>${escapeHtml(contact.email)}</strong></a>` : '',
            contact.website ? `<a class="detail-row" href="${escapeHtml(normalizeHref(contact.website))}" target="_blank" rel="noopener"><span>${iconMarkup('web')}</span><strong>${escapeHtml(contact.website)}</strong></a>` : '',
        ].filter(Boolean);
        if (contactRows.length) blocks.push(`<section class="detail-block"><h4>Contact</h4>${contactRows.join('')}</section>`);
        if (contact.address) {
            blocks.push(`<section class="detail-block"><h4>Address</h4><a class="detail-row" href="https://maps.google.com/?q=${encodeURIComponent(contact.address)}" target="_blank" rel="noopener"><span>${iconMarkup('pin')}</span><strong>${escapeHtml(contact.address)}</strong></a></section>`);
        }
        const socialRows = ['linkedin', 'instagram', 'twitter', 'github']
            .map((key) => contact[key] ? `<a class="detail-row" href="${escapeHtml(normalizeHref(contact[key]))}" target="_blank" rel="noopener"><span>${iconMarkup('web')}</span><strong>${escapeHtml(key)} · ${escapeHtml(contact[key])}</strong></a>` : '')
            .filter(Boolean);
        if (socialRows.length) blocks.push(`<section class="detail-block"><h4>Social</h4>${socialRows.join('')}</section>`);
        const extra = [
            contact.department ? `<div class="detail-row"><span></span><strong>${escapeHtml(contact.department)}</strong></div>` : '',
            contact.industry && contact.industry !== 'Other' ? `<div class="detail-row"><span></span><strong>${escapeHtml(contact.industry)}</strong></div>` : '',
            contact.notes ? `<div class="detail-row"><span>${iconMarkup('note')}</span><strong>${escapeHtml(contact.notes)}</strong></div>` : '',
        ].filter(Boolean);
        if (extra.length) blocks.push(`<section class="detail-block"><h4>More</h4>${extra.join('')}</section>`);
        return blocks.join('');
    }

    function openContactDetail(contact) {
        const view = document.getElementById('contactDetailView');
        if (!view || !contact) return;
        contact = normalizeSavedCard(contact);
        activeDetailContact = contact;
        detailShowingBack = false;
        document.getElementById('contactDetailTitle').textContent = contact.name || 'Saved card';
        const front = contact.frontImage || contact.originalImageUrl || contact.cachedImageUrl || '';
        const back = contact.backImage || contact.originalBackImageUrl || '';
        const photo = document.getElementById('contactDetailPhoto');
        const photoBack = document.getElementById('contactDetailPhotoBack');
        const flipCard = document.getElementById('contactDetailFlipCard');
        flipCard?.classList.remove('is-flipped');
        const armPhoto = (img, src) => {
            const face = img?.closest('.flip-card__face');
            if (!img || !face) return;
            if (!src) {
                img.removeAttribute('src');
                face.classList.remove('is-loading');
                return;
            }
            face.classList.add('is-loading');
            const finish = () => face.classList.remove('is-loading');
            img.onload = () => {
                if (img === photo && img.naturalWidth && img.naturalHeight && flipCard) {
                    flipCard.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`;
                }
                finish();
            };
            img.onerror = finish;
            img.src = src;
            if (img.complete) finish();
        };
        armPhoto(photo, front);
        armPhoto(photoBack, back);
        flipCard?.classList.toggle('is-single', !back);
        const hint = document.getElementById('contactDetailFlipHint');
        if (hint) hint.textContent = back ? 'Front · Tap to flip · Hold to view' : 'Front · Hold to view';

        const role = [contact.title, contact.company].filter(Boolean).join(' · ');
        document.getElementById('contactDetailIdentity').innerHTML = `
            <h3>${escapeHtml(contact.name || 'Unnamed contact')}</h3>
            ${contact.title ? `<p>${escapeHtml(contact.title)}</p>` : ''}
            ${contact.company ? `<p>${escapeHtml(contact.company)}</p>` : ''}
            ${!contact.title && !contact.company && role ? `<p>${escapeHtml(role)}</p>` : ''}
        `;

        const quick = document.getElementById('contactDetailQuick');
        quick.innerHTML = `
            <button type="button" class="btn-luxury" id="contactDetailSave"><span>Save to Phone</span></button>
            <button type="button" class="chip-btn" id="contactDetailRefer">Refer</button>
            <button type="button" class="chip-btn" id="contactDetailShare">Share Connection</button>
            <button type="button" class="chip-btn" id="contactDetailEditBtn">Edit</button>
        `;
        document.getElementById('contactDetailFields').innerHTML = renderDetailSections(contact);

        quick.querySelector('#contactDetailSave')?.addEventListener('click', () => {
            openSaveToPhoneModal(contact);
        });
        quick.querySelector('#contactDetailRefer')?.addEventListener('click', () => {
            openReferModal(contact);
        });
        quick.querySelector('#contactDetailShare')?.addEventListener('click', async () => {
            const result = await shareVCardContent(await vcardForContact(contact), contact);
            if (result === 'fallback') showToast('Connection copied and downloaded', 'success');
            else if (result !== 'aborted') showToast('Connection shared', 'success');
        });
        quick.querySelector('#contactDetailEditBtn')?.addEventListener('click', () => showEditContactModal(contact));

        view.classList.remove('hidden');
        view.setAttribute('aria-hidden', 'false');
        document.body.classList.add('contact-detail-open');
        view.querySelector('.card-detail__scroll')?.scrollTo(0, 0);
        if (!history.state || history.state.folioCard !== contact.cardId) {
            history.pushState({ folioCard: contact.cardId }, '');
        }
    }

    document.getElementById('closeSaveToPhoneModal')?.addEventListener('click', closeSaveToPhoneModal);
    document.getElementById('saveToPhoneModal')?.addEventListener('click', (e) => {
        if (e.target?.id === 'saveToPhoneModal') closeSaveToPhoneModal();
    });
    document.getElementById('saveToPhoneForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const draft = readSaveToPhoneDraft();
        if (!draft.name && !draft.phone && !draft.email) {
            showToast('Add at least a name, phone, or email', 'error');
            return;
        }
        const result = await saveContactToDevice(draft);
        if (result === 'aborted') return;
        // Stay on this card page — only close the edit sheet, never jump to home/scan.
        closeSaveToPhoneModal();
        if (activeDetailContact || phoneSaveSourceContact) {
            const stay = activeDetailContact || phoneSaveSourceContact;
            // Re-assert detail view in case Android/history tried to dismiss it.
            if (document.getElementById('contactDetailView')?.classList.contains('hidden') && stay?.cardId) {
                const fresh = contactsData.find((c) => c.cardId === stay.cardId) || stay;
                openContactDetail(fresh);
            }
        }
        if (result === 'opened') showToast('Opening Add Contact… Stay on this card when you come back', 'success');
        else if (result === 'shared') showToast('Pick Contacts to finish saving', 'success');
        else if (result === 'downloaded') showToast('Contact file downloaded — open it to save', 'success');
        else if (result === 'failed') showToast('Could not open Contacts — try Share to Contacts', 'error');
    });

    document.getElementById('saveToPhoneShareFallback')?.addEventListener('click', async () => {
        const draft = readSaveToPhoneDraft();
        if (!draft.name && !draft.phone && !draft.email) {
            showToast('Add at least a name, phone, or email', 'error');
            return;
        }
        const result = await shareContactToAndroidContacts(draft);
        if (result === 'aborted') return;
        closeSaveToPhoneModal();
        if (result === 'shared') showToast('Pick Contacts (or Files → Open) to save', 'success');
        else if (result === 'opened') showToast('Opening contact file…', 'success');
        else showToast('Could not share contact', 'error');
    });

    document.getElementById('contactDetailBack')?.addEventListener('click', () => closeContactDetail());
    document.getElementById('contactDetailEdit')?.addEventListener('click', () => {
        if (activeDetailContact) showEditContactModal(activeDetailContact);
    });
    document.getElementById('contactDetailMore')?.addEventListener('click', () => {
        if (activeDetailContact) showEditContactModal(activeDetailContact);
    });
    document.getElementById('contactDetailDelete')?.addEventListener('click', async () => {
        if (!activeDetailContact) return;
        if (!confirm('Delete this saved card?')) return;
        const id = activeDetailContact.cardId;
        closeContactDetail();
        await deleteContact(id);
    });

    const cardPhotoLightbox = document.getElementById('cardPhotoLightbox');
    const cardPhotoLightboxImg = document.getElementById('cardPhotoLightboxImg');
    let skipFlipAfterHold = false;

    function currentDetailPhotoSrc() {
        if (!activeDetailContact) return '';
        if (detailShowingBack) {
            return activeDetailContact.originalBackImageUrl
                || activeDetailContact.backImage
                || '';
        }
        return activeDetailContact.originalImageUrl
            || activeDetailContact.frontImage
            || activeDetailContact.cachedImageUrl
            || '';
    }

    function openCardPhotoLightbox(src) {
        const url = src || currentDetailPhotoSrc();
        if (!url || !cardPhotoLightbox || !cardPhotoLightboxImg) return;
        cardPhotoLightboxImg.src = url;
        cardPhotoLightbox.classList.remove('hidden');
        cardPhotoLightbox.setAttribute('aria-hidden', 'false');
        document.body.classList.add('card-photo-open');
    }

    function closeCardPhotoLightbox() {
        if (!cardPhotoLightbox) return;
        cardPhotoLightbox.classList.add('hidden');
        cardPhotoLightbox.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('card-photo-open');
    }

    document.getElementById('cardPhotoLightboxClose')?.addEventListener('click', (event) => {
        event.stopPropagation();
        closeCardPhotoLightbox();
    });
    cardPhotoLightbox?.addEventListener('click', (event) => {
        if (event.target === cardPhotoLightbox || event.target === cardPhotoLightboxImg) {
            closeCardPhotoLightbox();
        }
    });

    const flipCardEl = document.getElementById('contactDetailFlipCard');
    if (flipCardEl) {
        let holdTimer = null;
        let startX = 0;
        let startY = 0;
        const clearHold = () => {
            if (holdTimer) {
                window.clearTimeout(holdTimer);
                holdTimer = null;
            }
        };
        flipCardEl.addEventListener('pointerdown', (event) => {
            if (event.pointerType === 'mouse' && event.button !== 0) return;
            skipFlipAfterHold = false;
            startX = event.clientX;
            startY = event.clientY;
            clearHold();
            holdTimer = window.setTimeout(() => {
                holdTimer = null;
                skipFlipAfterHold = true;
                try { flipCardEl.releasePointerCapture(event.pointerId); } catch (e) { /* ignore */ }
                openCardPhotoLightbox();
            }, 430);
        });
        const cancelHold = (event) => {
            if (event && (Math.abs(event.clientX - startX) > 14 || Math.abs(event.clientY - startY) > 14)) {
                clearHold();
            }
        };
        flipCardEl.addEventListener('pointermove', cancelHold);
        flipCardEl.addEventListener('pointerup', clearHold);
        flipCardEl.addEventListener('pointercancel', clearHold);
        flipCardEl.addEventListener('contextmenu', (event) => event.preventDefault());
        flipCardEl.addEventListener('click', () => {
            if (skipFlipAfterHold) {
                skipFlipAfterHold = false;
                return;
            }
            if (!activeDetailContact) return;
            const back = activeDetailContact.backImage || activeDetailContact.originalBackImageUrl;
            if (!back) {
                openCardPhotoLightbox();
                return;
            }
            detailShowingBack = !detailShowingBack;
            flipCardEl.classList.toggle('is-flipped', detailShowingBack);
            const hintEl = document.getElementById('contactDetailFlipHint');
            if (hintEl) {
                hintEl.textContent = detailShowingBack ? 'Back · Tap to flip · Hold to view' : 'Front · Tap to flip · Hold to view';
            }
        });
    }
    document.getElementById('emptyScanBtn')?.addEventListener('click', () => {
        switchToTab('scan');
        startLiveCamera(document.getElementById('cameraPanel'));
    });
    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        if (cardPhotoLightbox && !cardPhotoLightbox.classList.contains('hidden')) {
            closeCardPhotoLightbox();
            return;
        }
        if (!document.getElementById('contactDetailView')?.classList.contains('hidden')) {
            closeContactDetail();
        }
    });
    window.addEventListener('popstate', () => {
        if (closingDetailFromPop) {
            closingDetailFromPop = false;
            return;
        }
        // Returning from Android Contacts / intent must not kick you to the home/scan page.
        if (Date.now() < ignoreDetailPopUntil && activeDetailContact) {
            history.pushState({ folioCard: activeDetailContact.cardId }, '');
            return;
        }
        if (!document.getElementById('referralPublicView')?.classList.contains('hidden')) {
            closeReferralPublic(true);
            return;
        }
        if (!document.getElementById('contactDetailView')?.classList.contains('hidden')) {
            closeContactDetail(true);
        }
        maybeOpenReferralFromPath();
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (!peekPhoneSaveReturn()) return;
        // Keep user on the same card after leaving the Contacts app.
        restoreContactAfterPhoneSave().catch(() => {});
    });

    window.addEventListener('pageshow', () => {
        if (!peekPhoneSaveReturn()) return;
        restoreContactAfterPhoneSave().catch(() => {});
    });

    // Reset Uploads
    resetBtn.addEventListener('click', () => {
        resetBtn.classList.add('hidden');
        if (processingStatus) processingStatus.textContent = '';
        uploadProgress.textContent = '';
        thumbnailGallery.innerHTML = '';
        scanCompleteMessage.classList.add('hidden');
        setScanProcessing(false);
        setUploadShimmer(false);
        pendingFrontUpload = null;
        const mascot = document.getElementById('scanMascot');
        const mascotLive = document.getElementById('scanMascotLive');
        if (mascot) mascot.src = '/assets/mascot-idle.svg';
        if (mascotLive) mascotLive.src = '/assets/mascot-idle.svg';
    });

    // Update createThumbnail function
    function createThumbnail(imageDataUrl, maxWidth = 150, maxHeight = 150, quality = 0.6) {
        return new Promise((resolve) => {
            const img = new Image();
            img.onload = function() {
                // Calculate new dimensions while maintaining aspect ratio
                let width = img.width;
                let height = img.height;
                
                if (width > height) {
                    if (width > maxWidth) {
                        height = Math.round(height * (maxWidth / width));
                        width = maxWidth;
                    }
                } else {
                    if (height > maxHeight) {
                        width = Math.round(width * (maxHeight / height));
                        height = maxHeight;
                    }
                }
                
                // Create canvas and draw resized image
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);
                
                // Convert to compressed data URL
                const thumbnailDataUrl = canvas.toDataURL('image/jpeg', quality);
                
                // Clean up
                resolve(thumbnailDataUrl);
            };
            img.src = imageDataUrl;
        });
    }

    // Keep card photos small for Postgres (iPhone HEIC/JPEG can be several MB).
    const SCAN_IMAGE_MAX_DIM = 1280;
    const SCAN_IMAGE_TARGET_BYTES = 100 * 1024;
    const SCAN_IMAGE_MIN_QUALITY = 0.42;

    function dataUrlByteSize(dataUrl) {
        const b64 = String(dataUrl || '').split(',')[1] || '';
        return Math.floor((b64.length * 3) / 4);
    }

    function scaleCanvas(source, maxDim) {
        let width = source.width || source.videoWidth || 1;
        let height = source.height || source.videoHeight || 1;
        const scale = Math.min(1, maxDim / Math.max(width, height));
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(source, 0, 0, width, height);
        return canvas;
    }

    function canvasToJpegUnderBudget(sourceCanvas, targetBytes = SCAN_IMAGE_TARGET_BYTES, startQuality = 0.76) {
        let canvas = sourceCanvas;
        let quality = startQuality;
        let dataUrl = canvas.toDataURL('image/jpeg', quality);

        const shrinkQuality = () => {
            while (dataUrlByteSize(dataUrl) > targetBytes && quality > SCAN_IMAGE_MIN_QUALITY + 0.01) {
                quality = Math.max(SCAN_IMAGE_MIN_QUALITY, Number((quality - 0.08).toFixed(2)));
                dataUrl = canvas.toDataURL('image/jpeg', quality);
            }
        };

        shrinkQuality();

        let attempts = 0;
        while (dataUrlByteSize(dataUrl) > targetBytes && attempts < 5 && Math.max(canvas.width, canvas.height) > 640) {
            attempts += 1;
            canvas = scaleCanvas(canvas, Math.round(Math.max(canvas.width, canvas.height) * 0.82));
            quality = Math.min(quality, 0.68);
            dataUrl = canvas.toDataURL('image/jpeg', quality);
            shrinkQuality();
        }
        return dataUrl;
    }

    async function compressImageFile(file, maxDim = SCAN_IMAGE_MAX_DIM, quality = 0.76) {
        const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error('Error reading file'));
            reader.readAsDataURL(file);
        });
        if (window.FolioCrop) {
            try {
                const source = await FolioCrop.loadCanvas(dataUrl);
                const cropped = FolioCrop.autoCrop(source);
                const frame = cropped.changed ? cropped.canvas : source;
                return canvasToJpegUnderBudget(scaleCanvas(frame, maxDim), SCAN_IMAGE_TARGET_BYTES, quality);
            } catch (err) {
                console.warn('FolioCrop compress fallback', err);
            }
        }
        return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
                const cropped = cropToVisitingCard(img);
                resolve(canvasToJpegUnderBudget(scaleCanvas(cropped, maxDim), SCAN_IMAGE_TARGET_BYTES, quality));
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
        });
    }

    function canvasFromImage(source) {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, source.width || source.videoWidth || 1);
        canvas.height = Math.max(1, source.height || source.videoHeight || 1);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        return canvas;
    }

    function centerCardBox(width, height) {
        const target = 1.65;
        let cropW;
        let cropH;
        if (width / height > target) {
            cropH = height * 0.86;
            cropW = cropH * target;
        } else {
            cropW = width * 0.9;
            cropH = cropW / target;
        }
        if (cropW > width) {
            cropW = width;
            cropH = cropW / target;
        }
        if (cropH > height) {
            cropH = height;
            cropW = cropH * target;
        }
        return {
            x: Math.max(0, (width - cropW) / 2),
            y: Math.max(0, (height - cropH) / 2),
            width: cropW,
            height: cropH,
        };
    }

    function detectCardBox(canvas) {
        const maxSide = 360;
        const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
        const w = Math.max(8, Math.round(canvas.width * scale));
        const h = Math.max(8, Math.round(canvas.height * scale));
        const probe = document.createElement('canvas');
        probe.width = w;
        probe.height = h;
        const ctx = probe.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(canvas, 0, 0, w, h);
        let data;
        try {
            data = ctx.getImageData(0, 0, w, h).data;
        } catch (err) {
            return centerCardBox(canvas.width, canvas.height);
        }
        const luma = new Uint8Array(w * h);
        for (let i = 0; i < luma.length; i += 1) {
            const j = i * 4;
            luma[i] = (data[j] * 299 + data[j + 1] * 587 + data[j + 2] * 114) / 1000;
        }
        const border = [];
        for (let x = 0; x < w; x += 1) {
            border.push(luma[x], luma[(h - 1) * w + x]);
        }
        for (let y = 0; y < h; y += 1) {
            border.push(luma[y * w], luma[y * w + w - 1]);
        }
        border.sort((a, b) => a - b);
        const bg = border[Math.floor(border.length / 2)];
        const thresh = 26;
        let minX = w;
        let minY = h;
        let maxX = 0;
        let maxY = 0;
        let count = 0;
        for (let y = 2; y < h - 2; y += 1) {
            for (let x = 2; x < w - 2; x += 1) {
                if (Math.abs(luma[y * w + x] - bg) > thresh) {
                    count += 1;
                    if (x < minX) minX = x;
                    if (y < minY) minY = y;
                    if (x > maxX) maxX = x;
                    if (y > maxY) maxY = y;
                }
            }
        }
        const boxW = Math.max(1, maxX - minX);
        const boxH = Math.max(1, maxY - minY);
        const coverage = (boxW * boxH) / (w * h);
        const aspect = canvas.width / canvas.height;
        if (coverage < 0.14 || coverage > 0.94 || boxW < w * 0.28 || boxH < h * 0.22) {
            if (aspect > 1.35 && aspect < 2.15) {
                return { x: 0, y: 0, width: canvas.width, height: canvas.height };
            }
            return centerCardBox(canvas.width, canvas.height);
        }
        const padX = boxW * 0.04;
        const padY = boxH * 0.05;
        const x = Math.max(0, (minX - padX) / scale);
        const y = Math.max(0, (minY - padY) / scale);
        const width = Math.min(canvas.width - x, (boxW + padX * 2) / scale);
        const height = Math.min(canvas.height - y, (boxH + padY * 2) / scale);
        return { x, y, width, height };
    }

    function cropCanvas(source, box) {
        const x = Math.max(0, Math.floor(box.x));
        const y = Math.max(0, Math.floor(box.y));
        const width = Math.max(1, Math.min(source.width - x, Math.round(box.width)));
        const height = Math.max(1, Math.min(source.height - y, Math.round(box.height)));
        const out = document.createElement('canvas');
        out.width = width;
        out.height = height;
        out.getContext('2d').drawImage(source, x, y, width, height, 0, 0, width, height);
        return out;
    }

    function cropToVisitingCard(source) {
        if (window.FolioCrop) {
            return FolioCrop.autoCrop(source).canvas;
        }
        const canvas = source.tagName === 'CANVAS' ? source : canvasFromImage(source);
        if (canvas.width < 12 || canvas.height < 12) return canvas;
        return cropCanvas(canvas, detectCardBox(canvas));
    }

    async function cropAndConfirm(file, sideLabel) {
        if (!window.FolioCrop) return file;
        const url = URL.createObjectURL(file);
        try {
            const canvas = await FolioCrop.loadCanvas(url);
            const cropped = FolioCrop.autoCrop(canvas);
            if (!cropped.changed) return file;
            return FolioCrop.toFile(cropped.canvas, `folio-${sideLabel || 'card'}-${Date.now()}.jpg`);
        } catch (err) {
            console.warn('Silent card crop fallback', err);
            return file;
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    async function recropStoredContact(contact) {
        if (!window.FolioCrop || !contact) return;
        const src = contact.originalImageUrl || contact.frontImage || contact.imageUrl || contact.cachedImageUrl;
        if (!src || !(src.startsWith('data:') || src.startsWith('blob:') || src.startsWith('http'))) return;
        try {
            const canvas = await FolioCrop.loadCanvas(src);
            if (!FolioCrop.needsRecrop(canvas)) {
                contact.frontImage = contact.frontImage || src;
                contact.originalImageUrl = contact.originalImageUrl || src;
                return;
            }
            const cropped = FolioCrop.autoCrop(canvas);
            contact.originalImageUrl = cropped.dataUrl;
            contact.frontImage = cropped.dataUrl;
            contact.cachedImageUrl = cropped.dataUrl;
            contact.imageUrl = cropped.dataUrl;
            try { localStorage.removeItem(`thumbnail_${contact.cardId}`); } catch (e) { /* ignore */ }
            try { localStorage.removeItem(`thumbnail_v2_${contact.cardId}`); } catch (e) { /* ignore */ }
            const backSrc = contact.originalBackImageUrl || contact.backImage;
            if (backSrc && (backSrc.startsWith('data:') || backSrc.startsWith('http'))) {
                const backCanvas = await FolioCrop.loadCanvas(backSrc);
                if (FolioCrop.needsRecrop(backCanvas)) {
                    const backCropped = FolioCrop.autoCrop(backCanvas);
                    contact.originalBackImageUrl = backCropped.dataUrl;
                    contact.backImage = backCropped.dataUrl;
                }
            }
        } catch (err) {
            console.warn('Could not recrop stored card', err);
        }
    }

    function mapOverlayToSourceBox(videoEl, overlayEl, sourceW, sourceH) {
        if (!videoEl || !overlayEl || !sourceW || !sourceH) return null;
        const videoRect = videoEl.getBoundingClientRect();
        const overlayRect = overlayEl.getBoundingClientRect();
        if (!videoRect.width || !overlayRect.width) return null;
        const videoAspect = sourceW / sourceH;
        const elAspect = videoRect.width / videoRect.height;
        let drawW;
        let drawH;
        let offX = 0;
        let offY = 0;
        if (videoAspect > elAspect) {
            drawH = videoRect.height;
            drawW = drawH * videoAspect;
            offX = (videoRect.width - drawW) / 2;
        } else {
            drawW = videoRect.width;
            drawH = drawW / videoAspect;
            offY = (videoRect.height - drawH) / 2;
        }
        const x = ((overlayRect.left - videoRect.left - offX) / drawW) * sourceW;
        const y = ((overlayRect.top - videoRect.top - offY) / drawH) * sourceH;
        const width = (overlayRect.width / drawW) * sourceW;
        const height = (overlayRect.height / drawH) * sourceH;
        const clampedX = Math.max(0, x);
        const clampedY = Math.max(0, y);
        return {
            x: clampedX,
            y: clampedY,
            width: Math.max(1, Math.min(sourceW - clampedX, width - (clampedX - x))),
            height: Math.max(1, Math.min(sourceH - clampedY, height - (clampedY - y))),
        };
    }

    function cropCanvasToGuide(sourceCanvas, videoEl, guideEl) {
        const box = mapOverlayToSourceBox(videoEl, guideEl, sourceCanvas.width, sourceCanvas.height);
        if (!box) return sourceCanvas;
        const inset = Math.min(box.width, box.height) * 0.012;
        box.x += inset;
        box.y += inset;
        box.width -= inset * 2;
        box.height -= inset * 2;
        if (box.width < 12 || box.height < 12) return sourceCanvas;
        return cropCanvas(sourceCanvas, box);
    }

    let ocrWorkerPromise = null;

    function tidyAddress(value) {
        let address = String(value || '').replace(/\s+/g, ' ').trim();
        if (!address) return '';
        address = address.replace(/\bChanna\b/gi, 'Chennai');
        address = address.replace(/\bChenai\b/gi, 'Chennai');
        address = address.replace(/\bChennat\b/gi, 'Chennai');
        if (/\b600\s?\d{3}\b/.test(address)) {
            address = address.replace(/\bChann[aei]+\b/gi, 'Chennai');
        }
        return address.replace(/[,\s]+$/g, '');
    }

    function repairPhoneDigits(digits) {
        let value = String(digits || '');
        if (value.length === 12 && value.startsWith('01') && /[6-9]/.test(value[2])) {
            value = `91${value.slice(2)}`;
        }
        if (value.length === 11 && value.startsWith('0') && /[6-9]/.test(value[1])) {
            value = value.slice(1);
        }
        if (value.length === 13 && value.startsWith('910') && /[6-9]/.test(value[3])) {
            value = `91${value.slice(3)}`;
        }
        return value;
    }

    function formatPhoneDigits(digits) {
        const value = repairPhoneDigits(digits);
        if (value.length === 12 && value.startsWith('91')) {
            return `+91 ${value.slice(2, 7)} ${value.slice(7)}`;
        }
        if (value.length === 10 && /[6-9]/.test(value[0])) {
            return `+91 ${value.slice(0, 5)} ${value.slice(5)}`;
        }
        if (value.length >= 8) return `+${value}`;
        return '';
    }

    function extractPhones(text) {
        const matches = String(text || '').match(/(?:\+|00)?\d[\d \t().\-/]{6,}\d/g) || [];
        const phones = [];
        const seen = new Set();
        matches.forEach((match) => {
            const digits = repairPhoneDigits(match.replace(/\D/g, ''));
            if (digits.length < 8 || digits.length > 15 || seen.has(digits)) return;
            const formatted = formatPhoneDigits(digits);
            if (!formatted) return;
            seen.add(digits);
            phones.push(formatted);
        });
        return phones.slice(0, 3);
    }

    function extractAddress(lines) {
        const hint = /\b(rd|road|st|street|ave|avenue|lane|nagar|layout|main|cross|block|floor|po box|city|near|opp|pin|plot|no\.?|chennai|mumbai|delhi|bengaluru|hyderabad|kolkata|pune)\b/i;
        const pin = /\b\d{3}\s?\d{3}\b/;
        const start = lines.findIndex((line) => hint.test(line) || pin.test(line) || /\d+[/,]\d+[A-Za-z]?/.test(line));
        if (start < 0) return '';
        const chunk = [];
        for (let i = start; i < Math.min(lines.length, start + 4); i += 1) {
            const line = lines[i];
            if (!line || line.includes('@')) continue;
            chunk.push(line);
            if (i > start && pin.test(line)) break;
        }
        return tidyAddress(chunk.join(', '));
    }

    function stripSideLabelPrefix(value) {
        let text = String(value || '').replace(/\s+/g, ' ').trim().replace(/^[\s\-:|]+|[\s\-:|]+$/g, '');
        if (!text) return '';
        if (/^(?:FRONT|BACK|FRONT\s+AND\s+BACK(?:\s+OF\s+THE\s+SAME\s+BUSINESS\s+CARD)?)\s*[:\-–—]?\s*$/i.test(text)) {
            return '';
        }
        text = text.replace(
            /^(?:FRONT|BACK)(?:\s+AND\s+BACK)?(?:\s+OF\s+THE\s+SAME\s+BUSINESS\s+CARD)?\s*[:\-–—]?\s*/i,
            ''
        ).trim().replace(/^[\s\-:|]+|[\s\-:|]+$/g, '');
        return text;
    }

    function scrubSideLabelsFromContact(contact) {
        if (!contact) return contact;
        ['name', 'company', 'department', 'title', 'jobTitle'].forEach((key) => {
            if (contact[key]) contact[key] = stripSideLabelPrefix(contact[key]);
        });
        return contact;
    }

    function parseCardTextLocally(rawText) {
        const text = (rawText || '').trim();
        const data = {
            name: '', company: '', department: '', title: '', email: '', phone: '',
            address: '', website: '', industry: 'Other', notes: '', tags: [], followUpDate: ''
        };
        if (!text) {
            data.notes = 'Could not read text automatically. Please edit this contact.';
            return data;
        }
        const emails = text.match(/[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/gi) || [];
        if (emails[0]) data.email = emails[0];
        const urls = text.match(/https?:\/\/[^\s]+|www\.[^\s]+/gi) || [];
        const website = urls.find((url) => !url.includes('@'));
        if (website) data.website = website.replace(/[.,;)]+$/, '');
        const phones = extractPhones(text);
        if (phones.length) data.phone = phones.join(' / ');
        const skip = new Set([
            data.email.toLowerCase(),
            data.website.toLowerCase(),
            'front',
            'back',
            ...phones.map((phone) => phone.toLowerCase()),
            ...phones.map((phone) => phone.replace(/\s/g, '')),
        ]);
        const leftover = text.split(/\n/).map((line) => stripSideLabelPrefix(line)).filter((line) => (
            line
            && !skip.has(line.toLowerCase())
            && !line.includes('@')
            && !/https?:\/\/|www\./i.test(line)
            && !/(?:\+|00)?\d[\d \t().\-/]{6,}\d/.test(line)
            && (line.match(/[A-Za-z]/g) || []).length >= 2
        ));
        const companyHint = /\b(inc|ltd|llc|pvt|gmbh|corp|co|company|group|studio|labs?|technologies|solutions|systems|enterprises|industries|traders|associates|facade)\b/i;
        if (leftover[0]) data.name = leftover[0].slice(0, 80);
        const companyLine = leftover.find((line) => companyHint.test(line));
        if (companyLine) {
            data.company = companyLine.slice(0, 80);
            if (data.name === data.company && leftover[1]) data.name = leftover[1].slice(0, 80);
        } else if (leftover[1]) {
            data.company = leftover[1].slice(0, 80);
        }
        const titleLine = leftover.find((line) => line !== data.name && line !== data.company);
        if (titleLine) data.title = titleLine.slice(0, 80);
        data.address = extractAddress(leftover);
        return scrubSideLabelsFromContact(data);
    }

    function repairContactFromOcr(contact, rawText) {
        if (!contact) return contact;
        scrubSideLabelsFromContact(contact);
        const parsed = parseCardTextLocally(rawText);
        const apiHasBadCode = /\+01\b/.test(contact.phone || '') || /(?:^|[^\d])01\s*\d{5}/.test(contact.phone || '');
        if (parsed.phone && (apiHasBadCode || !contact.phone)) {
            contact.phone = parsed.phone;
        } else if (contact.phone) {
            const repaired = extractPhones(contact.phone);
            if (repaired.length) contact.phone = repaired.join(' / ');
        }
        if (parsed.address && (!contact.address || parsed.address.length > String(contact.address).length + 3)) {
            contact.address = parsed.address;
        } else if (contact.address) {
            contact.address = tidyAddress(contact.address);
        }
        if (!contact.company && parsed.company) contact.company = parsed.company;
        if (!contact.email && parsed.email) contact.email = parsed.email;
        if (contact.name && /^front\b/i.test(contact.name)) {
            contact.name = stripSideLabelPrefix(contact.name) || parsed.name || contact.name;
        }
        return scrubSideLabelsFromContact(contact);
    }

    function contactLooksEmpty(contact) {
        if (!contact) return true;
        return !['name', 'company', 'title', 'email', 'phone', 'website']
            .some((key) => String(contact[key] || '').trim());
    }

    function scoreOcrText(text) {
        const value = (text || '').trim();
        if (!value) return -1;
        const emails = (value.match(/[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/gi) || []).length;
        const phones = (value.match(/(?:\+|00)?\d[\d \t().\-/]{6,}\d/g) || []).length;
        const urls = (value.match(/https?:\/\/|www\./gi) || []).length;
        const alnum = (value.match(/[A-Za-z0-9]/g) || []).length;
        if (alnum < 6) return 0;
        const words = value.split(/\s+/).filter(Boolean).length;
        const pin = (value.match(/\b\d{3}\s?\d{3}\b/g) || []).length;
        const india = /\+91|\b91\s?\d{10}\b/.test(value) ? 4 : 0;
        return emails * 10 + phones * 6 + urls * 4 + pin * 2 + india + Math.min(words, 50) * 0.35;
    }

    function enhanceOcrPixels(ctx, width, height, invert) {
        const imageData = ctx.getImageData(0, 0, width, height);
        const pixels = imageData.data;
        for (let i = 0; i < pixels.length; i += 4) {
            let value = (pixels[i] * 299 + pixels[i + 1] * 587 + pixels[i + 2] * 114) / 1000;
            if (invert) value = 255 - value;
            value = (value - 128) * 1.5 + 128;
            value = value < 112 ? Math.max(0, value - 22) : Math.min(255, value + 20);
            pixels[i] = pixels[i + 1] = pixels[i + 2] = value;
        }
        ctx.putImageData(imageData, 0, 0);
    }

    async function prepareImageForOcr(dataUrl) {
        return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
                let width = img.width;
                let height = img.height;
                const minSide = Math.min(width, height);
                const scale = minSide < 1400 ? 1400 / minSide : (Math.max(width, height) > 2400 ? 2400 / Math.max(width, height) : 1);
                width = Math.max(1, Math.round(width * scale));
                height = Math.max(1, Math.round(height * scale));
                let mean = 160;
                try {
                    const probe = document.createElement('canvas');
                    probe.width = 72;
                    probe.height = 48;
                    const probeCtx = probe.getContext('2d', { willReadFrequently: true });
                    probeCtx.drawImage(img, 0, 0, 72, 48);
                    const sample = probeCtx.getImageData(0, 0, 72, 48).data;
                    let sum = 0;
                    let count = 0;
                    for (let i = 0; i < sample.length; i += 4) {
                        sum += (sample[i] * 299 + sample[i + 1] * 587 + sample[i + 2] * 114) / 1000;
                        count += 1;
                    }
                    mean = sum / Math.max(1, count);
                } catch (err) {
                    console.warn('OCR brightness probe failed', err);
                }
                const dark = mean < 140;
                const render = (invert) => {
                    const canvas = document.createElement('canvas');
                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext('2d');
                    ctx.filter = 'grayscale(1)';
                    ctx.drawImage(img, 0, 0, width, height);
                    ctx.filter = 'none';
                    try {
                        enhanceOcrPixels(ctx, width, height, invert);
                    } catch (err) {
                        console.warn('OCR preprocess fallback:', err);
                    }
                    return canvas.toDataURL('image/jpeg', 0.95);
                };
                resolve({
                    primary: render(dark),
                    alternate: render(!dark),
                    dark,
                });
            };
            img.onerror = () => resolve({ primary: dataUrl, alternate: dataUrl, dark: false });
            img.src = dataUrl;
        });
    }

    async function ocrImageFile(source) {
        if (typeof Tesseract === 'undefined') return '';
        const sources = source && typeof source === 'object'
            ? [source.primary, source.alternate].filter(Boolean)
            : [source];
        const recognizeOnce = async (image, psm) => {
            if (Tesseract.createWorker) {
                if (!ocrWorkerPromise) {
                    ocrWorkerPromise = Tesseract.createWorker('eng');
                }
                const worker = await Promise.race([
                    ocrWorkerPromise,
                    new Promise((_, reject) => setTimeout(() => reject(new Error('OCR worker timeout')), 35000)),
                ]);
                if (worker.setParameters) {
                    await worker.setParameters({
                        tessedit_pageseg_mode: String(psm),
                        preserve_interword_spaces: '1',
                    });
                }
                const result = await Promise.race([
                    worker.recognize(image),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('OCR timeout')), 20000)),
                ]);
                return (result?.data?.text || '').trim();
            }
            if (!Tesseract.recognize) return '';
            const result = await Promise.race([
                Tesseract.recognize(image, 'eng', { tessedit_pageseg_mode: String(psm), logger: () => {} }),
                new Promise((resolve) => setTimeout(() => resolve(null), 20000)),
            ]);
            return (result?.data?.text || '').trim();
        };
        try {
            let best = '';
            let bestScore = -1;
            for (const image of sources) {
                for (const psm of [6, 4]) {
                    const text = await recognizeOnce(image, psm);
                    const score = scoreOcrText(text);
                    if (score > bestScore) {
                        best = text;
                        bestScore = score;
                    }
                    if (bestScore >= 14) return best;
                }
            }
            return best;
        } catch (err) {
            console.warn('Client OCR failed:', err);
            ocrWorkerPromise = null;
            return '';
        }
    }

    function rememberContacts(newContacts) {
        if (!newContacts?.length) return;
        contactsData = [...contactsData, ...newContacts];
        return cacheContactsSnapshot(contactsData);
    }

    function syncedImageUrl(cardId, side = 'front') {
        if (!cardId) return '';
        const sideQuery = side === 'back' ? '&side=back' : '';
        return `${API_URL}/images/${cardId}?userId=${encodeURIComponent(userId || '')}${sideQuery}`;
    }

    function applySyncedImagePointers(contact) {
        if (!contact?.cardId) return contact;
        const hasFront = contact.hasImage
            || (contact.imageUrl && !String(contact.imageUrl).startsWith('data:'))
            || contact.originalImageUrl
            || contact.frontImage;
        const hasBack = contact.hasBackImage
            || (contact.backImageUrl && !String(contact.backImageUrl).startsWith('data:'))
            || contact.originalBackImageUrl
            || contact.backImage;
        if (hasFront) {
            contact.imageUrl = contact.imageUrl && String(contact.imageUrl).startsWith('db:')
                ? contact.imageUrl
                : (contact.imageUrl || 'db:front');
            // Keep local data URL for immediate display if present; otherwise use API pointer.
            if (!contact.originalImageUrl || !String(contact.originalImageUrl).startsWith('data:')) {
                contact.originalImageUrl = syncedImageUrl(contact.cardId, 'front');
            }
            if (!contact.frontImage || !String(contact.frontImage).startsWith('data:')) {
                contact.frontImage = contact.originalImageUrl;
            }
        }
        if (hasBack) {
            contact.backImageUrl = contact.backImageUrl && String(contact.backImageUrl).startsWith('db:')
                ? contact.backImageUrl
                : (contact.backImageUrl || 'db:back');
            if (!contact.originalBackImageUrl || !String(contact.originalBackImageUrl).startsWith('data:')) {
                contact.originalBackImageUrl = syncedImageUrl(contact.cardId, 'back');
            }
            if (!contact.backImage || !String(contact.backImage).startsWith('data:')) {
                contact.backImage = contact.originalBackImageUrl;
            }
        }
        return contact;
    }

    async function fetchContactImageDataUrl(cardId, side = 'front') {
        const url = syncedImageUrl(cardId, side);
        const response = await fetch(url, {
            headers: authHeaders(),
            credentials: 'include',
        });
        if (!response.ok) {
            throw new Error(`Image ${response.status}`);
        }
        const blob = await response.blob();
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    function mergeContactFields(base, extra) {
        const merged = { ...(base || {}) };
        Object.entries(extra || {}).forEach(([key, value]) => {
            if (value === undefined || value === null || value === '') return;
            if (!merged[key]) merged[key] = value;
        });
        return merged;
    }

    async function processBusinessCardSides(files) {
        const sides = Array.from(files || []).filter(Boolean).slice(0, 2);
        if (!sides.length) throw new Error('No card image provided');

        const payloads = [];
        for (let i = 0; i < sides.length; i += 1) {
            const file = sides[i];
            if (!file || !file.type.startsWith('image/')) {
                throw new Error('Invalid file type. Please upload an image.');
            }
            if (file.size > 12 * 1024 * 1024) {
                throw new Error('File too large. Maximum size is 12MB.');
            }
            const preparing = sides.length > 1
                ? `Preparing ${i === 0 ? 'front' : 'back'}…`
                : 'Preparing card…';
            if (processingStatus) processingStatus.textContent = preparing;
            setScanProcessing(true, 'Reading your card', 'Using AI vision');
            const imageDataUrl = await compressImageFile(file);
            payloads.push({
                imageDataUrl,
                imageBase64: imageDataUrl.split(',')[1],
                rawText: '',
            });
        }

        const withImages = (contact) => {
            if (!contact) return contact;
            // Local preview for this device right after scan…
            contact.originalImageUrl = payloads[0].imageDataUrl;
            contact.frontImage = payloads[0].imageDataUrl;
            contact.cachedImageUrl = payloads[0].imageDataUrl;
            contact.imageUrl = contact.imageUrl || 'db:front';
            contact.originalBackImageUrl = payloads[1]?.imageDataUrl || contact.originalBackImageUrl || '';
            contact.backImage = payloads[1]?.imageDataUrl || contact.backImage || '';
            if (payloads[1]) contact.backImageUrl = contact.backImageUrl || 'db:back';
            contact.hasImage = true;
            contact.hasBackImage = Boolean(payloads[1]);
            contact.sides = payloads.length;
            contact.jobTitle = contact.jobTitle || contact.title || '';
            contact.syncStatus = 'synced';
            return applySyncedImagePointers(contact);
        };

        const runDeviceOcr = async () => {
            setScanProcessing(true, 'Reading your card', 'Trying a second pass on this device');
            for (let i = 0; i < payloads.length; i += 1) {
                const reading = payloads.length > 1
                    ? `Reading ${i === 0 ? 'front' : 'back'} of card…`
                    : 'Reading card text…';
                if (processingStatus) processingStatus.textContent = reading;
                const ocrSource = await prepareImageForOcr(payloads[i].imageDataUrl);
                payloads[i].rawText = await ocrImageFile(ocrSource);
            }
            const combinedText = payloads.map((payload, index) => {
                const label = payloads.length > 1 ? (index === 0 ? 'FRONT' : 'BACK') : '';
                return label ? `${label}\n${payload.rawText}` : payload.rawText;
            }).join('\n\n');
            const localContact = withImages({
                ...parseCardTextLocally(combinedText),
                userId,
                cardId: (crypto.randomUUID && crypto.randomUUID()) || `local-${Date.now()}`,
                dateAdded: new Date().toISOString(),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });
            return repairContactFromOcr(localContact, combinedText);
        };

        if (processingStatus) processingStatus.textContent = 'Reading with AI vision…';
        setScanProcessing(true, 'Reading your card', 'Using AI vision');

        try {
            const response = await fetch(`${API_URL}/scan`, {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({
                    images: payloads.map((payload) => payload.imageBase64),
                    rawTexts: payloads.map((payload) => payload.rawText),
                    twoSided: payloads.length > 1,
                    userId: userId
                })
            });

            if (!response.ok) {
                throw new Error(`${response.status} ${response.statusText}`);
            }

            const result = await response.json();
            let newContacts = result?.contacts || [];
            if (newContacts.length && !contactLooksEmpty(newContacts[0])) {
                newContacts = newContacts.map((contact, index) => withImages(index === 0 ? contact : contact));
                await rememberContacts(newContacts);
                return { contacts: newContacts };
            }
        } catch (err) {
            console.warn('AI vision scan failed, falling back to on-device OCR:', err);
        }

        const localContact = await runDeviceOcr();
        if (processingStatus) processingStatus.textContent = 'Saving contact…';
        setScanProcessing(true, 'Saving your card', 'Almost done');
        try {
            const response = await fetch(`${API_URL}/scan`, {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({
                    images: payloads.map((payload) => payload.imageBase64),
                    rawTexts: payloads.map((payload) => payload.rawText),
                    twoSided: payloads.length > 1,
                    userId: userId
                })
            });
            if (response.ok) {
                const result = await response.json();
                let newContacts = result?.contacts || [];
                if (newContacts.length) {
                    newContacts = newContacts.map((contact, index) => {
                        const merged = contactLooksEmpty(contact)
                            ? mergeContactFields(localContact, contact)
                            : mergeContactFields(contact, localContact);
                        return withImages(index === 0 ? repairContactFromOcr(merged, payloads.map((p) => p.rawText).join('\n\n')) : merged);
                    });
                    await rememberContacts(newContacts);
                    return { contacts: newContacts };
                }
            }
        } catch (err) {
            console.warn('Scan API failed, saving locally from OCR:', err);
        }
        localContact.syncStatus = 'local-only';
        await rememberContacts([localContact]);
        if (typeof showToast === 'function') {
            showToast('Saved on this device only — cloud sync failed. Check your connection and try again.', 'warning');
        }
        return { contacts: [localContact] };
    }

    async function processBusinessCardFile(file) {
        return processBusinessCardSides([file]);
    }
    
    // Function to show original image in a modal
    function showOriginalImage(contactOrUrl) {
        const contact = contactOrUrl && typeof contactOrUrl === 'object'
            ? contactOrUrl
            : { originalImageUrl: contactOrUrl };
        const frontUrl = contact.originalImageUrl || '';
        const backUrl = contact.originalBackImageUrl || '';
        let imageModal = document.getElementById('originalImageModal');
        if (!imageModal) {
            const modalHtml = `
                <div id="originalImageModal" class="fixed inset-0 bg-black bg-opacity-75 hidden flex items-center justify-center z-50">
                    <div class="relative max-w-4xl w-full mx-4 card-preview-modal">
                        <button id="closeImageModal" class="absolute top-2 right-2 bg-white rounded-full p-1 shadow-lg" type="button" aria-label="Close">
                            <svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                            </svg>
                        </button>
                        <div id="cardPreviewTabs" class="card-preview-tabs hidden">
                            <button type="button" id="cardPreviewFrontBtn" class="card-preview-tab is-active">Front</button>
                            <button type="button" id="cardPreviewBackBtn" class="card-preview-tab">Back</button>
                        </div>
                        <img id="originalImage" src="" alt="Original business card" class="max-h-[90vh] max-w-full object-contain rounded shadow-lg">
                    </div>
                </div>
            `;
            document.body.insertAdjacentHTML('beforeend', modalHtml);
            imageModal = document.getElementById('originalImageModal');
            document.getElementById('closeImageModal').addEventListener('click', () => {
                imageModal.classList.add('hidden');
            });
            imageModal.addEventListener('click', (e) => {
                if (e.target === imageModal) {
                    imageModal.classList.add('hidden');
                }
            });
            document.getElementById('cardPreviewFrontBtn').addEventListener('click', () => {
                const img = document.getElementById('originalImage');
                img.src = imageModal.dataset.frontUrl || img.src;
                document.getElementById('cardPreviewFrontBtn').classList.add('is-active');
                document.getElementById('cardPreviewBackBtn').classList.remove('is-active');
            });
            document.getElementById('cardPreviewBackBtn').addEventListener('click', () => {
                const img = document.getElementById('originalImage');
                img.src = imageModal.dataset.backUrl || img.src;
                document.getElementById('cardPreviewBackBtn').classList.add('is-active');
                document.getElementById('cardPreviewFrontBtn').classList.remove('is-active');
            });
        }

        imageModal.dataset.frontUrl = frontUrl;
        imageModal.dataset.backUrl = backUrl;
        const tabs = document.getElementById('cardPreviewTabs');
        const frontBtn = document.getElementById('cardPreviewFrontBtn');
        const backBtn = document.getElementById('cardPreviewBackBtn');
        tabs.classList.toggle('hidden', !backUrl);
        frontBtn.classList.add('is-active');
        backBtn.classList.remove('is-active');
        document.getElementById('originalImage').src = frontUrl || backUrl;
        imageModal.classList.remove('hidden');
    }

    // Track if contacts are currently being loaded
    async function hydrateContactsFromCache() {
        const cached = await loadCachedContactsSnapshot();
        if (!cached?.length) return false;
        contactsData = cached
            .filter((c) => c && c.cardId !== '__PROFILE__' && c.kind !== 'profile' && c.kind !== 'slug-alias')
            .map((c) => {
                const contact = normalizeSavedCard({ ...c });
                applySyncedImagePointers(contact);
                const thumb = localStorage.getItem(`thumbnail_v2_${contact.cardId}`);
                if (thumb) contact.cachedImageUrl = thumb;
                return contact;
            });
        updateTagFilterOptions();
        updateFollowUpHint();
        filterAndSortContacts();
        return contactsData.length > 0;
    }

    async function enrichContactMedia(contact) {
        normalizeSavedCard(contact);
        applySyncedImagePointers(contact);
        try {
            const needsFrontFetch = contact.hasImage
                || (contact.imageUrl && String(contact.imageUrl).startsWith('db:'))
                || (contact.originalImageUrl && String(contact.originalImageUrl).includes('/images/'));
            const needsBackFetch = contact.hasBackImage
                || (contact.backImageUrl && String(contact.backImageUrl).startsWith('db:'))
                || (contact.originalBackImageUrl && String(contact.originalBackImageUrl).includes('/images/'));

            if (needsFrontFetch && (!contact.originalImageUrl || !String(contact.originalImageUrl).startsWith('data:'))) {
                contact.originalImageUrl = syncedImageUrl(contact.cardId, 'front');
            }
            if (needsBackFetch && (!contact.originalBackImageUrl || !String(contact.originalBackImageUrl).startsWith('data:'))) {
                contact.originalBackImageUrl = syncedImageUrl(contact.cardId, 'back');
            }

            const cachedThumbnail = localStorage.getItem(`thumbnail_v2_${contact.cardId}`);
            if (cachedThumbnail) {
                contact.cachedImageUrl = cachedThumbnail;
            } else if (contact.originalImageUrl && contact.originalImageUrl.startsWith('data:')) {
                const thumbnailDataUrl = await createThumbnail(contact.originalImageUrl, 720, 420, 0.82);
                try {
                    localStorage.setItem(`thumbnail_v2_${contact.cardId}`, thumbnailDataUrl);
                } catch (e) {
                    console.warn('Could not cache thumbnail in localStorage:', e);
                }
                contact.cachedImageUrl = thumbnailDataUrl;
            } else if (needsFrontFetch) {
                try {
                    const imageDataUrl = await fetchContactImageDataUrl(contact.cardId, 'front');
                    contact.originalImageUrl = imageDataUrl;
                    contact.frontImage = imageDataUrl;
                    await recropStoredContact(contact);
                    const thumbnailDataUrl = await createThumbnail(contact.originalImageUrl, 720, 420, 0.82);
                    try {
                        localStorage.setItem(`thumbnail_v2_${contact.cardId}`, thumbnailDataUrl);
                    } catch (e) {
                        console.warn('Could not cache thumbnail in localStorage:', e);
                    }
                    contact.cachedImageUrl = thumbnailDataUrl;
                } catch (imgErr) {
                    console.warn(`Could not fetch synced image for ${contact.cardId}:`, imgErr);
                    contact.cachedImageUrl = contact.originalImageUrl || '';
                }
            }

            if (needsBackFetch && (!contact.originalBackImageUrl || String(contact.originalBackImageUrl).includes('/images/'))) {
                try {
                    contact.originalBackImageUrl = await fetchContactImageDataUrl(contact.cardId, 'back');
                    contact.backImage = contact.originalBackImageUrl;
                } catch (backErr) {
                    console.warn(`Could not fetch back image for ${contact.cardId}:`, backErr);
                }
            }

            await recropStoredContact(contact);
            normalizeSavedCard(contact);
        } catch (error) {
            console.warn(`Error creating thumbnail for contact ${contact.cardId}:`, error);
            contact.cachedImageUrl = contact.originalImageUrl || contact.frontImage;
        }
    }

    async function loadContacts() {
        if (!userId) {
            console.error('No userId available');
            return;
        }

        if (loadContactsPromise) {
            console.log('Already loading contacts, skipping duplicate call');
            return loadContactsPromise;
        }

        isLoadingContacts = true;
        showContactsLoading(
            'Restoring your cards…',
            'Fetching saved contacts from your account.'
        );

        loadContactsPromise = (async () => {
            try {
                // Instant paint from device cache while the network request runs.
                const hadCache = await hydrateContactsFromCache();
                if (hadCache) {
                    showContactsLoading(
                        'Syncing your cards…',
                        'Updating from your account — almost there.'
                    );
                    // Keep list visible under a soft sync state: hide full-page empty loader
                    // once we already have cached cards to show.
                    if (contactsData.length > 0) hideContactsLoading();
                }

                const response = await fetch(`${API_URL}/contacts?userId=${encodeURIComponent(userId)}`, {
                    headers: authHeaders(),
                    credentials: 'include',
                });
                if (!response.ok) {
                    throw new Error('Failed to load contacts');
                }

                const data = await response.json();
                console.log('Loaded contacts data:', data);

                if (Array.isArray(data)) {
                    contactsData = data;
                } else if (data.contacts && Array.isArray(data.contacts)) {
                    contactsData = data.contacts;
                } else {
                    console.error('Invalid contacts data format:', data);
                    showToast('Error loading contacts: Invalid data format', 'error');
                    return;
                }
                contactsData = contactsData.filter((c) => c && c.cardId !== '__PROFILE__' && c.kind !== 'profile' && c.kind !== 'slug-alias');

                for (const contact of contactsData) {
                    normalizeSavedCard(contact);
                    applySyncedImagePointers(contact);
                    const thumb = localStorage.getItem(`thumbnail_v2_${contact.cardId}`);
                    if (thumb) contact.cachedImageUrl = thumb;
                }

                // Paint the list immediately — don't wait on image downloads.
                isLoadingContacts = false;
                hideContactsLoading();
                await cacheContactsSnapshot(contactsData);
                updateTagFilterOptions();
                updateFollowUpHint();
                filterAndSortContacts();
                try {
                    updateNetworkVisualization();
                    updateNetworkAnalytics();
                } catch (vizErr) {
                    console.warn('Viz update deferred:', vizErr);
                }

                // Enrich images/thumbnails in the background, then refresh previews.
                for (const contact of contactsData) {
                    await enrichContactMedia(contact);
                }
                await cacheContactsSnapshot(contactsData);
                filterAndSortContacts();
                try {
                    updateNetworkVisualization();
                    updateNetworkAnalytics();
                } catch (vizErr) {
                    console.warn('Viz update skipped:', vizErr);
                }
            } catch (error) {
                console.error('Error loading contacts:', error);
                const cached = await loadCachedContactsSnapshot();
                if (cached && cached.length) {
                    contactsData = cached;
                    for (const contact of contactsData) {
                        normalizeSavedCard(contact);
                        await recropStoredContact(contact);
                    }
                    await cacheContactsSnapshot(contactsData);
                    updateTagFilterOptions();
                    updateFollowUpHint();
                    filterAndSortContacts();
                    try {
                        updateNetworkVisualization();
                        updateNetworkAnalytics();
                    } catch (vizErr) {
                        console.warn('Offline viz update skipped:', vizErr);
                    }
                    showToast('Offline — showing cached contacts', 'warning');
                } else {
                    showToast('Failed to load contacts', 'error');
                    filterAndSortContacts();
                }
            } finally {
                isLoadingContacts = false;
                hideContactsLoading();
                if (contactsData.length === 0) {
                    filterAndSortContacts();
                }
                loadContactsPromise = null;
            }
        })();

        return loadContactsPromise;
    }

    // Global functions for contact management
    async function deleteContact(cardId) {
        if (!userId) {
            console.error('No userId available');
            showToast('Please sign in to delete contacts', 'error');
            return;
        }

        // Store the cardId in the modal's dataset
        deleteContactModal.dataset.cardId = cardId;
        // Show the modal
        deleteContactModal.classList.remove('hidden');
    }

    function showEditContactModal(contact) {
        // If we received a cardId instead of a contact object, find the contact
        if (typeof contact === 'string') {
            const cardId = contact;
            contact = contactsData.find(c => c.cardId === cardId);
            if (!contact) {
                console.error('Contact not found for cardId:', cardId);
                showToast('Error: Contact not found');
                return;
            }
        }

        // Debug: Log contact object to check for problematic characters
        console.debug('showEditContactModal: contact object:', contact);

        const modal = document.getElementById('editContactModal');
        const form = document.getElementById('editContactForm');

        // Store the original contact data
        form.dataset.originalContact = JSON.stringify(contact);

        // Defensive: Ensure all fields exist and are strings
        try {
            document.getElementById('editCardId').value = contact.cardId || '';
            document.getElementById('editName').value = contact.name || '';
            document.getElementById('editTitle').value = contact.title || '';
            document.getElementById('editCompany').value = contact.company || '';
            document.getElementById('editDepartment').value = contact.department || '';
            document.getElementById('editIndustry').value = contact.industry || '';
            document.getElementById('editEmail').value = contact.email || '';
            document.getElementById('editPhone').value = contact.phone || '';
            document.getElementById('editWebsite').value = contact.website || '';
            document.getElementById('editAddress').value = contact.address || '';
            document.getElementById('editTags').value = (Array.isArray(contact.tags) ? contact.tags : parseTagsInput(contact.tags)).join(', ');
            document.getElementById('editNotes').value = contact.notes || '';
            document.getElementById('editFollowUpDate').value = contact.followUpDate || '';
            const dateAdded = contact.dateAdded ? String(contact.dateAdded).slice(0, 10) : '';
            document.getElementById('editDateAdded').value = dateAdded;
        } catch (err) {
            console.error('showEditContactModal: Error setting input values', err, contact);
            showToast('Error populating edit modal fields');
        }

        // Debug: Log the address value being set
        console.debug('showEditContactModal: address value:', contact.address);

        // Show the modal
        modal.classList.remove('hidden');
        
        // Focus the first input field
        document.getElementById('editName').focus();
        
        // Prevent body scrolling when modal is open
        document.body.style.overflow = 'hidden';
    }

    function hideEditContactModal() {
        const modal = document.getElementById('editContactModal');
        modal.classList.add('hidden');
        // Restore body scrolling
        document.body.style.overflow = '';
    }

    // Update event listeners for modal closing
    document.getElementById('closeEditModal').addEventListener('click', hideEditContactModal);
    document.getElementById('cancelEditBtn').addEventListener('click', hideEditContactModal);

    // Close modal when clicking outside
    document.getElementById('editContactModal').addEventListener('click', (e) => {
        if (e.target === e.currentTarget) {
            hideEditContactModal();
        }
    });

    // Close modal on escape key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !document.getElementById('editContactModal').classList.contains('hidden')) {
            hideEditContactModal();
        }
    });

    // Update form submission to use the new hide function
    editContactForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const form = e.target;
        const originalContact = JSON.parse(form.dataset.originalContact);
        
        // Create updated contact object, preserving all original fields
        const updatedContact = {
            name: document.getElementById('editName').value,
            title: document.getElementById('editTitle').value,
            company: document.getElementById('editCompany').value,
            department: document.getElementById('editDepartment').value,
            industry: document.getElementById('editIndustry').value,
            email: document.getElementById('editEmail').value,
            phone: document.getElementById('editPhone').value,
            website: document.getElementById('editWebsite').value,
            address: document.getElementById('editAddress').value,
            notes: document.getElementById('editNotes').value,
            tags: parseTagsInput(document.getElementById('editTags').value),
            followUpDate: document.getElementById('editFollowUpDate').value || '',
            dateAdded: document.getElementById('editDateAdded').value
        };
        
        console.log('Updating contact:', updatedContact);
        
        try {
            const response = await fetch(`${API_URL}/contacts/${originalContact.cardId}?userId=${encodeURIComponent(userId)}`, {
                method: 'PUT',
                headers: authHeaders(),
                body: JSON.stringify(updatedContact)
            });

            if (!response.ok) {
                throw new Error('Failed to update contact');
            }

            const persisted = normalizeSavedCard({
                ...originalContact,
                ...updatedContact,
                originalImageUrl: originalContact.originalImageUrl,
                originalBackImageUrl: originalContact.originalBackImageUrl,
                frontImage: originalContact.frontImage || originalContact.originalImageUrl,
                backImage: originalContact.backImage || originalContact.originalBackImageUrl,
                cachedImageUrl: originalContact.cachedImageUrl,
                imageUrl: originalContact.imageUrl || 'db:front',
                backImageUrl: originalContact.backImageUrl,
                hasImage: originalContact.hasImage !== false,
                hasBackImage: Boolean(originalContact.hasBackImage || originalContact.backImageUrl),
                updatedAt: new Date().toISOString(),
            });
            applySyncedImagePointers(persisted);            const index = contactsData.findIndex(c => c.cardId === originalContact.cardId);
            if (index !== -1) {
                contactsData[index] = persisted;
            }

            await cacheContactsSnapshot(contactsData);
            updateTagFilterOptions();
            
            hideEditContactModal();
            refreshAllVisualizations();
            if (activeDetailContact && activeDetailContact.cardId === persisted.cardId) {
                openContactDetail(persisted);
            }
            if (pendingReviewContact && pendingReviewContact.cardId === persisted.cardId) {
                openScanReview(persisted);
            }
            showToast('Card updated', 'success');
        } catch (error) {
            console.error('Error updating contact:', error);
            const persisted = normalizeSavedCard({
                ...originalContact,
                ...updatedContact,
                originalImageUrl: originalContact.originalImageUrl,
                originalBackImageUrl: originalContact.originalBackImageUrl,
                frontImage: originalContact.frontImage || originalContact.originalImageUrl,
                backImage: originalContact.backImage || originalContact.originalBackImageUrl,
                cachedImageUrl: originalContact.cachedImageUrl,
                updatedAt: new Date().toISOString(),
            });
            const index = contactsData.findIndex(c => c.cardId === originalContact.cardId);
            if (index !== -1) {
                contactsData[index] = persisted;
                await cacheContactsSnapshot(contactsData);
                updateTagFilterOptions();
                hideEditContactModal();
                refreshAllVisualizations();
                if (activeDetailContact && activeDetailContact.cardId === persisted.cardId) {
                    openContactDetail(persisted);
                }
                if (pendingReviewContact && pendingReviewContact.cardId === persisted.cardId) {
                    openScanReview(persisted);
                }
                showToast('Card updated on this device', 'success');
                return;
            }
            showToast('Failed to update contact', 'error');
        }
    });

    const INDUSTRY_PALETTE = ['#e8a54b', '#7eb6ff', '#5ec8d8', '#c9b08a', '#8fd18a', '#e08b8b', '#b9a0e8', '#f0c36a', '#6f8fbf', '#f2a7c3', '#9ad0a0', '#d7c4a3'];
    const INDUSTRY_COLORS = {
        Construction: '#e8a54b',
        Electrical: '#7eb6ff',
        Plumbing: '#5ec8d8',
        HVAC: '#8fd0ff',
        'Architecture & Design': '#c9b08a',
        'Real Estate': '#d7c4a3',
        Technology: '#b59bff',
        Healthcare: '#8fd18a',
        Finance: '#f0c36a',
        Manufacturing: '#c4b5a0',
        Retail: '#f2a7c3',
        Education: '#b9a0e8',
        Legal: '#d7d3ea',
        Consulting: '#9ad0c8',
        Hospitality: '#e7a08c',
        Transportation: '#6f8fbf',
        Energy: '#e2c16b',
        Telecommunications: '#7ec8e3',
        Media: '#d98bb8',
        Agriculture: '#9dcc8a',
        Government: '#aeb8c9',
        'Non-Profit': '#c9b6e8',
        Automotive: '#d0a080',
        Other: '#9aa3b5',
        Leadership: '#f0c36a',
        Management: '#7eb6ff',
        Sales: '#f2a7c3',
        Design: '#c9b08a',
        Engineering: '#8fd18a',
        'Field work': '#e8a54b',
        Advisory: '#b9a0e8',
        Administration: '#aeb8c9',
        Operations: '#5ec8d8',
        General: '#9aa3b5'
    };
    const industryColorIndex = new Map();
    const INDUSTRY_RULES = [
        ['Electrical', /electric|electrician|switchgear|wiring|voltage|power system|\bcontrols?\b|\bplc\b|scada/i],
        ['Plumbing', /plumb|sanitary|drainage/i],
        ['HVAC', /hvac|air[\s-]?condition|ventilation|chiller|refrigerat/i],
        ['Architecture & Design', /architect|interior/i],
        ['Construction', /construct|builder|contractor|civil|concrete|mason|infrastructure|\bmep\b|site engineer/i],
        ['Real Estate', /real estate|realtor|property/i],
        ['Healthcare', /health|hospital|clinic|pharma|medical|doctor|dental/i],
        ['Finance', /bank|financ|invest|insurance|capital|accountan/i],
        ['Legal', /\blaw\b|legal|attorney|advocate/i],
        ['Education', /school|university|college|education|academy/i],
        ['Technology', /software|technolog|developer|\bit\b|saas|digital|cyber|data/i],
        ['Energy', /\benergy\b|solar|renewable|utility|\boil\b|\bgas\b/i],
        ['Telecommunications', /telecom|wireless|broadband/i],
        ['Transportation', /logistic|transport|shipping|freight|airline|supply chain/i],
        ['Hospitality', /hotel|hospitality|restaurant|tourism/i],
        ['Retail', /retail|\bstore\b|ecommerce|\bshop\b/i],
        ['Manufacturing', /manufactur|factory|industrial/i],
        ['Media', /\bmedia\b|marketing|advertis|publish/i],
        ['Agriculture', /agri|farm|crop/i],
        ['Automotive', /automotive|vehicle|\bmotor\b/i],
        ['Consulting', /consult/i],
        ['Government', /government|municipal|ministry/i],
        ['Non-Profit', /non-?profit|foundation|\bngo\b/i]
    ];
    const ROLE_RULES = [
        ['Leadership', /\b(ceo|cto|cfo|coo|founder|owner|partner|president|director|principal|proprietor)\b/i],
        ['Management', /\b(manager|head|supervisor)\b/i],
        ['Sales', /\b(sales|business development|account executive)\b/i],
        ['Design', /\b(design|creative|architect)\b/i],
        ['Engineering', /\b(engineer|developer)\b/i],
        ['Field work', /\b(technician|installer|operator|foreman|electrician|plumber)\b/i],
        ['Advisory', /\b(consult|advisor|analyst)\b/i],
        ['Administration', /\b(admin|assistant|coordinator|receptionist)\b/i],
        ['Operations', /\b(operation|procurement|project|logistics)\b/i]
    ];
    const SPECIALTY_RULES = [
        ['Controls', /control|automation|\bplc\b|scada/i],
        ['Installation', /install|wiring|commission/i],
        ['Maintenance', /maintenance|repair|\bservice\b/i],
        ['Civil works', /civil|structural|concrete/i],
        ['Project management', /project manager|project management/i],
        ['Site operations', /\bsite\b|foreman/i],
        ['Interior', /interior/i],
        ['Software', /software|developer|\bsaas\b/i],
        ['Sales', /\bsales\b|business development/i],
        ['Design', /\bdesign\b/i]
    ];
    let aiCategoryTried = false;
    let networkControlsBound = false;

    function cardClueText(contact) {
        const tags = Array.isArray(contact.tags) ? contact.tags.join(' ') : (contact.tags || '');
        return [contact.company, contact.title, contact.department, contact.notes, contact.website, contact.industry, tags]
            .filter(Boolean)
            .join(' ');
    }

    function inferIndustry(contact) {
        const blob = cardClueText(contact);
        for (const [name, pattern] of INDUSTRY_RULES) {
            if (pattern.test(blob)) return name;
        }
        const current = (contact.industry || '').trim();
        if (current && current !== 'Other' && current !== 'Unknown') return current;
        return 'Other';
    }

    function inferRole(contact) {
        const title = `${contact.title || ''} ${contact.department || ''}`;
        for (const [name, pattern] of ROLE_RULES) {
            if (pattern.test(title)) return name;
        }
        return 'General';
    }

    function inferSpecialty(contact) {
        const blob = cardClueText(contact);
        for (const [name, pattern] of SPECIALTY_RULES) {
            if (pattern.test(blob)) return name;
        }
        return inferRole(contact);
    }

    function networkColor(name) {
        if (INDUSTRY_COLORS[name]) return INDUSTRY_COLORS[name];
        if (!industryColorIndex.has(name)) industryColorIndex.set(name, industryColorIndex.size);
        return INDUSTRY_PALETTE[industryColorIndex.get(name) % INDUSTRY_PALETTE.length];
    }

    function applyLocalCategories() {
        contactsData.forEach((contact) => {
            if (contact.categorySource === 'ai' && contact.specialty && contact.industry && contact.industry !== 'Other') return;
            if (!contact.industry || contact.industry === 'Other' || contact.industry === 'Unknown') {
                const guessed = inferIndustry(contact);
                if (guessed !== 'Other') contact.industry = guessed;
            }
            if (!contact.specialty) contact.specialty = inferSpecialty(contact);
        });
    }

    function cardNeedsAiCategory(contact) {
        const industry = (contact.industry || '').trim();
        const specialty = (contact.specialty || '').trim();
        if (contact.categorySource === 'ai' && specialty && industry && industry !== 'Other' && industry !== 'Unknown') {
            return false;
        }
        return true;
    }

    function setNetworkMapNote(message) {
        const note = document.getElementById('networkMapNote');
        if (note && message) note.textContent = message;
    }

    async function ensureAiCategories() {
        applyLocalCategories();
        if (aiCategoryTried || !contactsData.length) return;
        if (!contactsData.some(cardNeedsAiCategory)) return;
        aiCategoryTried = true;
        setNetworkMapNote('Folio is sorting your cards into industries…');
        try {
            const response = await fetch(`${API_URL}/categorize`, {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({ userId })
            });
            if (!response.ok) throw new Error('categorize failed');
            const data = await response.json();
            (data.categories || []).forEach((item) => {
                const contact = contactsData.find((entry) => entry.cardId === item.cardId);
                if (!contact) return;
                if (item.industry) contact.industry = item.industry;
                if (item.specialty) contact.specialty = item.specialty;
                if (item.categorySource) contact.categorySource = item.categorySource;
            });
            if (!networkContent.classList.contains('hidden')) {
                updateNetworkVisualization();
                updateNetworkAnalytics();
            }
            setNetworkMapNote(data.source === 'ai'
                ? 'Split by industry, then by specialty. Tap a slice to see who is in it.'
                : 'Grouped from the details on your cards.');
        } catch (error) {
            console.error('Industry categorization failed:', error);
            setNetworkMapNote('Grouped from the details on your cards.');
        }
    }

    function displayIndustry(contact) {
        const industry = (contact.industry || '').trim();
        if (industry && industry !== 'Unknown') return industry;
        return inferIndustry(contact);
    }

    function displaySpecialty(contact) {
        return (contact.specialty || '').trim() || inferSpecialty(contact);
    }

    let networkFindChip = '';
    let networkFindValue = '';
    let networkDeskBound = false;
    let networkReferralsTried = false;

    function contactTags(contact) {
        return Array.isArray(contact.tags) ? contact.tags : parseTagsInput(contact.tags);
    }

    function contactCity(contact) {
        const address = String(contact.address || '').trim();
        if (!address) return '';
        const parts = address.split(',').map((part) => part.trim()).filter(Boolean);
        if (parts.length >= 3) return parts[parts.length - 2] || parts[parts.length - 1];
        if (parts.length === 2) return parts[1];
        return parts[0] || '';
    }

    function daysSinceAdded(contact) {
        const raw = contact.dateAdded || contact.createdAt || '';
        const date = new Date(raw);
        if (Number.isNaN(date.getTime())) return null;
        return Math.floor((Date.now() - date.getTime()) / 86400000);
    }

    function contactWarmth(contact) {
        const follow = getFollowUpStatus(contact.followUpDate);
        if (follow === 'overdue' || follow === 'dueSoon') return 'Follow-up';
        const age = daysSinceAdded(contact);
        if (age !== null && age <= 7) return 'New';
        const notes = String(contact.notes || '').trim();
        if ((age !== null && age >= 30) && !notes && !contact.followUpDate) return 'Cold';
        return 'Warm';
    }

    function contactHaystack(contact) {
        return [
            contact.name, contact.title, contact.company, contact.department,
            displayIndustry(contact), displaySpecialty(contact), inferRole(contact),
            contact.email, contact.phone, contact.address, contact.notes, contact.website,
            contactTags(contact).join(' '), contactCity(contact), contactWarmth(contact)
        ].filter(Boolean).join(' ').toLowerCase();
    }

    function whatsAppHref(phone) {
        let digits = normalizePhone(firstPhoneNumber(phone));
        if (!digits) return '';
        if (digits.length === 10) digits = `91${digits}`;
        return `https://wa.me/${digits}`;
    }

    function startNetworkScan() {
        switchToTab('scan');
        startLiveCamera(document.getElementById('cameraPanel'));
    }

    function networkPersonMarkup(contact, reason) {
        const role = [contact.title, contact.company].filter(Boolean).join(' · ');
        const phone = firstPhoneNumber(contact.phone);
        const wa = whatsAppHref(contact.phone);
        return `
            <article class="network-person-card" data-card="${escapeHtml(contact.cardId)}">
                <div class="network-person-card__top">
                    <div>
                        <p class="network-person-card__name">${escapeHtml(contact.name || 'Unnamed')}</p>
                        <p class="network-person-card__meta">${escapeHtml(role || displaySpecialty(contact) || displayIndustry(contact))}</p>
                        ${reason ? `<p class="network-person-card__reason">${escapeHtml(reason)}</p>` : ''}
                    </div>
                    <span class="network-count">${escapeHtml(contactWarmth(contact))}</span>
                </div>
                <div class="network-person-card__actions">
                    ${phone ? `<a class="chip-btn" href="tel:${escapeHtml(phone)}">Call</a>` : ''}
                    ${wa ? `<a class="chip-btn" href="${escapeHtml(wa)}" target="_blank" rel="noopener">WhatsApp</a>` : ''}
                    ${contact.email ? `<a class="chip-btn" href="mailto:${escapeHtml(contact.email)}">Email</a>` : ''}
                    <button type="button" class="chip-btn" data-network-open="${escapeHtml(contact.cardId)}">Open</button>
                    <button type="button" class="chip-btn chip-btn--accent" data-network-refer="${escapeHtml(contact.cardId)}">Refer</button>
                </div>
            </article>
        `;
    }

    function bindNetworkPersonActions(root) {
        if (!root) return;
        root.querySelectorAll('[data-network-open]').forEach((button) => {
            button.addEventListener('click', () => {
                const contact = contactsData.find((item) => item.cardId === button.dataset.networkOpen);
                if (contact) openContactDetail(contact);
            });
        });
        root.querySelectorAll('[data-network-refer]').forEach((button) => {
            button.addEventListener('click', () => {
                const contact = contactsData.find((item) => item.cardId === button.dataset.networkRefer);
                if (contact) openReferModal(contact);
            });
        });
    }

    function referredContactKeys() {
        const keys = new Set();
        [...(referralsCache.given || []), ...(referralsCache.received || [])].forEach((item) => {
            const contact = item.contact || {};
            if (contact.cardId) keys.add(`id:${contact.cardId}`);
            if (contact.email) keys.add(`email:${normalizeEmail(contact.email)}`);
            if (contact.phone) keys.add(`phone:${normalizePhone(contact.phone)}`);
            if (contact.name) keys.add(`name:${String(contact.name).trim().toLowerCase()}`);
        });
        return keys;
    }

    function contactWasReferred(contact, keys) {
        return keys.has(`id:${contact.cardId}`)
            || (contact.email && keys.has(`email:${normalizeEmail(contact.email)}`))
            || (contact.phone && keys.has(`phone:${normalizePhone(contact.phone)}`))
            || (contact.name && keys.has(`name:${String(contact.name).trim().toLowerCase()}`));
    }

    function openReferralItems() {
        return [...(referralsCache.received || []), ...(referralsCache.given || [])]
            .filter((item) => !['closed', 'done', 'completed', 'cancelled'].includes(String(item.status || '').toLowerCase()));
    }

    function buildDoNextItems() {
        const items = [];
        const seen = new Set();
        const push = (contact, reason, rank) => {
            if (!contact || seen.has(contact.cardId)) return;
            seen.add(contact.cardId);
            items.push({ contact, reason, rank });
        };

        contactsData.forEach((contact) => {
            const status = getFollowUpStatus(contact.followUpDate);
            if (status === 'overdue') push(contact, `Overdue follow-up · ${contact.followUpDate}`, 1);
        });
        contactsData.forEach((contact) => {
            const status = getFollowUpStatus(contact.followUpDate);
            if (status === 'dueSoon') push(contact, `Follow-up due · ${contact.followUpDate}`, 2);
        });
        contactsData.forEach((contact) => {
            const age = daysSinceAdded(contact);
            if (age !== null && age <= 7 && !contact.followUpDate) {
                push(contact, 'Saved this week · set a follow-up', 3);
            }
        });
        contactsData.forEach((contact) => {
            if (!String(contact.notes || '').trim()) {
                push(contact, 'No notes yet · add where you met', 4);
            }
        });

        return items.sort((a, b) => a.rank - b.rank).slice(0, 8);
    }

    function renderNetworkPulse() {
        const pulse = document.getElementById('networkPulse');
        const lead = document.getElementById('networkLead');
        if (!pulse) return;
        const overdue = contactsData.filter((c) => getFollowUpStatus(c.followUpDate) === 'overdue').length;
        const dueSoon = contactsData.filter((c) => getFollowUpStatus(c.followUpDate) === 'dueSoon').length;
        const openRefs = openReferralItems().length;
        const followCount = overdue + dueSoon;
        pulse.innerHTML = `
            <div class="network-pulse__tile"><span>Follow-ups</span><strong>${followCount}</strong></div>
            <div class="network-pulse__tile"><span>Open referrals</span><strong>${openRefs}</strong></div>
            <div class="network-pulse__tile"><span>People</span><strong>${contactsData.length}</strong></div>
        `;
        if (lead) {
            if (!contactsData.length) {
                lead.textContent = 'Follow up, find the right person, and pass work on.';
            } else if (followCount || openRefs) {
                lead.textContent = `${followCount} follow-up${followCount === 1 ? '' : 's'} waiting. ${openRefs} referral${openRefs === 1 ? '' : 's'} still open.`;
            } else {
                lead.textContent = `${contactsData.length} saved card${contactsData.length === 1 ? '' : 's'}. Find someone, or pass work on.`;
            }
        }
    }

    function renderNetworkDoNext() {
        const list = document.getElementById('networkDoNext');
        const count = document.getElementById('networkDoNextCount');
        if (!list) return;
        const items = buildDoNextItems();
        if (count) count.textContent = items.length ? `${items.length}` : '';
        if (!items.length) {
            list.innerHTML = '<p class="network-empty-copy">Nothing urgent. New cards and follow-ups will land here.</p>';
            return;
        }
        list.innerHTML = items.map((item) => networkPersonMarkup(item.contact, item.reason)).join('');
        bindNetworkPersonActions(list);
    }

    function findFacetValues(chip) {
        const counts = new Map();
        contactsData.forEach((contact) => {
            let value = '';
            if (chip === 'industry') value = displayIndustry(contact);
            else if (chip === 'company') value = (contact.company || '').trim();
            else if (chip === 'city') value = contactCity(contact);
            else if (chip === 'role') value = inferRole(contact);
            else if (chip === 'warmth') value = contactWarmth(contact);
            if (!value) return;
            counts.set(value, (counts.get(value) || 0) + 1);
        });
        return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    }

    function contactMatchesFind(contact, query) {
        if (networkFindChip && networkFindValue) {
            const current = networkFindChip === 'industry' ? displayIndustry(contact)
                : networkFindChip === 'company' ? (contact.company || '').trim()
                : networkFindChip === 'city' ? contactCity(contact)
                : networkFindChip === 'role' ? inferRole(contact)
                : contactWarmth(contact);
            if (current !== networkFindValue) return false;
        }
        if (!query) return true;
        return contactHaystack(contact).includes(query);
    }

    function renderNetworkFind() {
        const chips = document.getElementById('networkFindChips');
        const values = document.getElementById('networkFindValues');
        const results = document.getElementById('networkFindResults');
        const input = document.getElementById('networkFindInput');
        if (!results) return;
        chips?.querySelectorAll('[data-find-chip]').forEach((button) => {
            button.classList.toggle('is-active', button.dataset.findChip === networkFindChip);
        });
        if (values) {
            if (!networkFindChip) {
                values.classList.add('hidden');
                values.innerHTML = '';
            } else {
                values.classList.remove('hidden');
                values.innerHTML = findFacetValues(networkFindChip).map(([value, count]) => `
                    <button type="button" class="chip-btn${networkFindValue === value ? ' is-active' : ''}" data-find-value="${escapeHtml(value)}">${escapeHtml(value)} · ${count}</button>
                `).join('') || '<p class="network-empty-copy">No values on these cards yet.</p>';
                values.querySelectorAll('[data-find-value]').forEach((button) => {
                    button.addEventListener('click', () => {
                        networkFindValue = networkFindValue === button.dataset.findValue ? '' : button.dataset.findValue;
                        renderNetworkFind();
                    });
                });
            }
        }
        const query = (input?.value || '').trim().toLowerCase();
        if (!query && !networkFindValue) {
            results.innerHTML = '<p class="network-empty-copy">Type a need or pick a filter to find the right person.</p>';
            return;
        }
        const matches = contactsData.filter((contact) => contactMatchesFind(contact, query)).slice(0, 12);
        if (!matches.length) {
            results.innerHTML = '<p class="network-empty-copy">No one in your cards matches that yet.</p>';
            return;
        }
        results.innerHTML = matches.map((contact) => networkPersonMarkup(contact, [displayIndustry(contact), contactCity(contact)].filter(Boolean).join(' · '))).join('');
        bindNetworkPersonActions(results);
    }

    function renderNetworkCompanies() {
        const root = document.getElementById('networkCompanies');
        if (!root) return;
        const groups = new Map();
        contactsData.forEach((contact) => {
            const company = (contact.company || '').trim();
            if (!company) return;
            if (!groups.has(company)) groups.set(company, []);
            groups.get(company).push(contact);
        });
        const clusters = Array.from(groups.entries())
            .filter(([, people]) => people.length >= 2)
            .sort((a, b) => b[1].length - a[1].length)
            .slice(0, 8);
        if (!clusters.length) {
            root.innerHTML = '<p class="network-empty-copy">When two cards share a company, they will group here for introductions.</p>';
            return;
        }
        root.innerHTML = clusters.map(([company, people]) => `
            <div class="network-group">
                <button type="button" class="network-group__head network-person" data-company-toggle="${escapeHtml(company)}">
                    <span>
                        <strong class="network-group__title">${escapeHtml(company)}</strong>
                        <em class="network-group__meta">${people.length} people · tap to open</em>
                    </span>
                </button>
                <div class="network-group__people hidden">
                    ${people.map((contact) => networkPersonMarkup(contact, inferRole(contact))).join('')}
                </div>
            </div>
        `).join('');
        root.querySelectorAll('[data-company-toggle]').forEach((button) => {
            button.addEventListener('click', () => {
                const people = button.parentElement?.querySelector('.network-group__people');
                people?.classList.toggle('hidden');
            });
        });
        bindNetworkPersonActions(root);
    }

    function formatBucketDay(date) {
        return date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    }

    function renderNetworkBuckets() {
        const root = document.getElementById('networkBuckets');
        if (!root) return;
        const referred = referredContactKeys();
        const recent = [];
        const byDay = new Map();
        contactsData.forEach((contact) => {
            const age = daysSinceAdded(contact);
            if (age === null || age > 14) return;
            const date = new Date(contact.dateAdded || contact.createdAt);
            const key = Number.isNaN(date.getTime()) ? 'Recent' : formatBucketDay(date);
            if (!byDay.has(key)) byDay.set(key, []);
            byDay.get(key).push(contact);
        });
        byDay.forEach((people, label) => recent.push({ label, people, note: `${people.length} card${people.length === 1 ? '' : 's'} from this day` }));

        const cold = contactsData.filter((contact) => {
            const age = daysSinceAdded(contact);
            return age !== null && age >= 30 && !String(contact.notes || '').trim() && !contact.followUpDate && !contactWasReferred(contact, referred);
        });

        const tagGroups = new Map();
        contactsData.forEach((contact) => {
            contactTags(contact).forEach((tag) => {
                if (!tagGroups.has(tag)) tagGroups.set(tag, []);
                tagGroups.get(tag).push(contact);
            });
        });
        const tagged = Array.from(tagGroups.entries())
            .filter(([, people]) => people.length >= 2)
            .sort((a, b) => b[1].length - a[1].length)
            .slice(0, 4)
            .map(([tag, people]) => ({ label: tag, people, note: `${people.length} cards tagged ${tag}` }));

        const groups = [...recent, ...tagged];
        if (cold.length) groups.push({ label: 'Going cold', people: cold, note: 'Saved 30+ days ago, with no notes or reminder' });

        if (!groups.length) {
            root.innerHTML = '<p class="network-empty-copy">Cards from the last two weeks, shared tags, and unused contacts will group here.</p>';
            return;
        }
        root.innerHTML = groups.map((group, index) => `
            <div class="network-group">
                <button type="button" class="network-group__head network-person" data-bucket-toggle="${index}">
                    <span>
                        <strong class="network-group__title">${escapeHtml(group.label)}</strong>
                        <em class="network-group__meta">${escapeHtml(group.note)}</em>
                    </span>
                </button>
                <div class="network-group__people hidden">
                    ${group.people.map((contact) => networkPersonMarkup(contact, contactWasReferred(contact, referred) ? 'Already referred' : '')).join('')}
                </div>
            </div>
        `).join('');
        root.querySelectorAll('[data-bucket-toggle]').forEach((button) => {
            button.addEventListener('click', () => {
                button.parentElement?.querySelector('.network-group__people')?.classList.toggle('hidden');
            });
        });
        bindNetworkPersonActions(root);
    }

    function scoreReferralMatch(contact, tokens) {
        const fields = [
            [displayIndustry(contact), 4],
            [displaySpecialty(contact), 4],
            [contact.title, 3],
            [contact.notes, 3],
            [contactTags(contact).join(' '), 3],
            [contact.department, 2],
            [inferRole(contact), 2],
            [contact.company, 2],
            [contactCity(contact), 2],
            [contact.address, 1]
        ];
        let score = 0;
        const hits = [];
        tokens.forEach((token) => {
            fields.forEach(([value, weight]) => {
                if (String(value || '').toLowerCase().includes(token)) {
                    score += weight;
                    if (!hits.includes(token)) hits.push(token);
                }
            });
        });
        return { score, hits };
    }

    function renderNetworkMatches(query) {
        const root = document.getElementById('networkMatchResults');
        if (!root) return;
        const stop = new Set(['the', 'and', 'for', 'with', 'from', 'who', 'can', 'need', 'work', 'job', 'someone']);
        const tokens = String(query || '').toLowerCase().split(/[^a-z0-9+]+/).filter((token) => token.length > 2 && !stop.has(token));
        if (!tokens.length) {
            root.innerHTML = '<p class="network-empty-copy">Describe the job, trade, or city to rank people you can refer.</p>';
            return;
        }
        const ranked = contactsData
            .map((contact) => ({ contact, ...scoreReferralMatch(contact, tokens) }))
            .filter((item) => item.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 6);
        if (!ranked.length) {
            root.innerHTML = '<p class="network-empty-copy">No saved card matches that need yet. Scan someone who can do the work.</p>';
            return;
        }
        root.innerHTML = ranked.map((item) => networkPersonMarkup(
            item.contact,
            `Matched ${item.hits.slice(0, 3).join(', ')}`
        )).join('');
        bindNetworkPersonActions(root);
    }

    function renderNetworkGaps() {
        const root = document.getElementById('networkGaps');
        if (!root) return;
        const gaps = [];
        const industries = {};
        const roles = {};
        contactsData.forEach((contact) => {
            const industry = displayIndustry(contact);
            industries[industry] = (industries[industry] || 0) + 1;
            const role = inferRole(contact);
            roles[role] = (roles[role] || 0) + 1;
        });
        const ranked = Object.entries(industries).sort((a, b) => b[1] - a[1]);
        const complements = {
            Electrical: ['HVAC', 'Construction', 'Architecture & Design', 'Plumbing'],
            Construction: ['Electrical', 'Plumbing', 'HVAC', 'Architecture & Design'],
            Plumbing: ['Electrical', 'Construction', 'HVAC'],
            HVAC: ['Electrical', 'Construction', 'Plumbing'],
            'Architecture & Design': ['Construction', 'Real Estate'],
            Manufacturing: ['Electrical', 'Transportation', 'Consulting'],
            Technology: ['Finance', 'Consulting', 'Media']
        };
        if (ranked[0]) {
            const [top, count] = ranked[0];
            const share = Math.round((count / contactsData.length) * 100);
            if (share >= 45) {
                gaps.push({
                    title: `${top} is most of the book`,
                    text: `${count} of ${contactsData.length} cards sit there. Scan people who buy from or work beside ${top}.`
                });
            }
            (complements[top] || []).forEach((need) => {
                if (!industries[need]) {
                    gaps.push({
                        title: `No ${need} cards yet`,
                        text: `You already know ${top} people. A ${need} contact would make referrals easier.`
                    });
                }
            });
        }
        if ((roles.Leadership || 0) === 0 && contactsData.length >= 3) {
            gaps.push({
                title: 'No owners or directors yet',
                text: 'Most cards are working roles. A decision maker helps you pass bigger jobs.'
            });
        }
        const missingFollow = contactsData.filter((contact) => {
            const age = daysSinceAdded(contact);
            return age !== null && age <= 14 && !contact.followUpDate;
        }).length;
        if (missingFollow) {
            gaps.push({
                title: `${missingFollow} recent card${missingFollow === 1 ? '' : 's'} with no follow-up`,
                text: 'Set a reminder while the conversation is still warm.'
            });
        }
        if (!gaps.length) {
            gaps.push({
                title: 'The mix is usable',
                text: 'Keep scanning people outside your strongest industry so Network can match more referrals.'
            });
        }
        root.innerHTML = gaps.slice(0, 4).map((gap) => `
            <div class="network-gap">
                <strong>${escapeHtml(gap.title)}</strong>
                <p class="network-empty-copy">${escapeHtml(gap.text)}</p>
            </div>
        `).join('');
    }

    function showNetworkEmpty(isEmpty) {
        document.getElementById('networkEmpty')?.classList.toggle('hidden', !isEmpty);
        document.getElementById('networkDesk')?.classList.toggle('hidden', isEmpty);
    }

    async function ensureNetworkReferrals() {
        if (networkReferralsTried || !userId) return;
        networkReferralsTried = true;
        try {
            const response = await fetch(`${API_URL}/referrals`, {
                headers: authHeaders(),
                credentials: 'include',
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) return;
            referralsCache = {
                given: Array.isArray(data.given) ? data.given : [],
                received: Array.isArray(data.received) ? data.received : [],
            };
            if (!networkContent.classList.contains('hidden')) renderNetworkDesk();
        } catch (error) {
            console.warn('Network referrals skipped:', error);
        }
    }

    function renderNetworkDesk() {
        if (!document.getElementById('networkDesk')) return;
        applyLocalCategories();
        if (!contactsData.length) {
            showNetworkEmpty(true);
            renderNetworkPulse();
            return;
        }
        showNetworkEmpty(false);
        renderNetworkPulse();
        renderNetworkDoNext();
        renderNetworkFind();
        renderNetworkCompanies();
        renderNetworkBuckets();
        const matchQuery = document.getElementById('networkMatchInput')?.value || '';
        if (matchQuery.trim()) renderNetworkMatches(matchQuery);
        else {
            const matchRoot = document.getElementById('networkMatchResults');
            if (matchRoot && !matchRoot.dataset.ready) {
                matchRoot.innerHTML = '<p class="network-empty-copy">Describe the job, trade, or city to rank people you can refer.</p>';
                matchRoot.dataset.ready = '1';
            }
        }
        renderNetworkGaps();
        ensureNetworkReferrals();
        const map = document.getElementById('networkMapDetails');
        if (map?.open) updateNetworkVisualization();
    }

    function bindNetworkDesk() {
        if (networkDeskBound) return;
        networkDeskBound = true;
        document.getElementById('networkEmptyScanBtn')?.addEventListener('click', startNetworkScan);
        document.getElementById('networkGapScanBtn')?.addEventListener('click', startNetworkScan);
        document.getElementById('networkFindInput')?.addEventListener('input', () => renderNetworkFind());
        document.getElementById('networkFindChips')?.addEventListener('click', (event) => {
            const button = event.target.closest('[data-find-chip]');
            if (!button) return;
            const chip = button.dataset.findChip;
            if (networkFindChip === chip) {
                networkFindChip = '';
                networkFindValue = '';
            } else {
                networkFindChip = chip;
                networkFindValue = '';
            }
            renderNetworkFind();
        });
        document.getElementById('networkMatchForm')?.addEventListener('submit', (event) => {
            event.preventDefault();
            const matchRoot = document.getElementById('networkMatchResults');
            if (matchRoot) matchRoot.dataset.ready = '1';
            renderNetworkMatches(document.getElementById('networkMatchInput')?.value || '');
        });
        document.getElementById('networkMapDetails')?.addEventListener('toggle', (event) => {
            if (event.currentTarget.open) updateNetworkVisualization();
        });
    }

    function buildNetworkTree(contacts, mode) {
        const groups = new Map();
        contacts.forEach((contact) => {
            const industry = displayIndustry(contact);
            const specialty = displaySpecialty(contact);
            const role = inferRole(contact);
            const innerKey = mode === 'role' ? role : industry;
            const outerKey = mode === 'role' ? industry : specialty;
            if (!groups.has(innerKey)) groups.set(innerKey, new Map());
            const bucket = groups.get(innerKey);
            if (!bucket.has(outerKey)) bucket.set(outerKey, []);
            bucket.get(outerKey).push({
                cardId: contact.cardId,
                name: contact.name || 'Unnamed',
                title: contact.title || '',
                specialty
            });
        });
        return {
            name: 'You',
            children: Array.from(groups.entries()).map(([inner, buckets]) => ({
                name: inner,
                children: Array.from(buckets.entries()).map(([outer, people]) => ({
                    name: outer,
                    value: people.length,
                    people
                }))
            }))
        };
    }

    function peopleInNode(node) {
        const leaves = node.leaves ? node.leaves() : [node];
        const seen = new Set();
        const people = [];
        leaves.forEach((leaf) => {
            (leaf.data.people || []).forEach((person) => {
                if (!person || seen.has(person.cardId)) return;
                seen.add(person.cardId);
                people.push(person);
            });
        });
        return people;
    }

    function renderNetworkSlice(node) {
        const detail = document.getElementById('networkSliceDetail');
        if (!detail) return;
        if (!node || node.depth === 0) {
            detail.classList.add('hidden');
            detail.innerHTML = '';
            return;
        }
        const people = peopleInNode(node);
        const parent = node.depth > 1 && node.parent ? node.parent.data.name : '';
        const title = parent ? `${parent} · ${node.data.name}` : node.data.name;
        detail.classList.remove('hidden');
        detail.innerHTML = `
            <div class="network-slice__head">
                <strong>${escapeHtml(title)}</strong>
                <span>${people.length} contact${people.length === 1 ? '' : 's'}</span>
            </div>
            ${people.map((person) => `
                <button type="button" class="network-person" data-card="${escapeHtml(person.cardId)}">
                    <span>
                        <strong>${escapeHtml(person.name || 'Unnamed')}</strong>
                        <em>${escapeHtml(person.title || person.specialty || '')}</em>
                    </span>
                </button>
            `).join('')}
        `;
        detail.querySelectorAll('[data-card]').forEach((button) => {
            button.addEventListener('click', () => {
                const contact = contactsData.find((item) => item.cardId === button.dataset.card);
                if (contact) openContactDetail(contact);
            });
        });
    }

    function renderNetworkLegend(nodes) {
        const legend = document.getElementById('networkLegend');
        if (!legend) return;
        legend.innerHTML = nodes.filter((node) => node.depth === 1).map((node) => `
            <span class="network-legend__item">
                <i class="network-legend__swatch" style="background:${networkColor(node.data.name)}"></i>
                ${escapeHtml(node.data.name)} · ${node.value}
            </span>
        `).join('');
    }

    function updateNetworkVisualization() {
        const networkContainer = document.getElementById('networkGraph');
        if (!networkContainer) return;

        try {
            if (window.currentSimulation) {
                try { window.currentSimulation.stop(); } catch (error) { /* previous force layout */ }
                window.currentSimulation = null;
            }
            networkContainer.innerHTML = '';
            const legend = document.getElementById('networkLegend');
            const detail = document.getElementById('networkSliceDetail');

            if (!contactsData || contactsData.length === 0) {
                networkContainer.innerHTML = '<div class="network-empty">Save a card to see how your network splits by industry.</div>';
                if (legend) legend.innerHTML = '';
                if (detail) {
                    detail.classList.add('hidden');
                    detail.innerHTML = '';
                }
                updateCompanyDistributionChart();
                updateIndustryInsightsChart();
                return;
            }

            applyLocalCategories();
            if (typeof d3 === 'undefined') {
                networkContainer.innerHTML = '<div class="network-empty">The map is still loading.</div>';
                return;
            }

            const mode = document.getElementById('networkViewType')?.value === 'role' ? 'role' : 'industry';
            const width = networkContainer.clientWidth || 360;
            const height = networkContainer.clientHeight || 380;
            const radius = Math.max(120, Math.min(width, height) / 2 - 12);

            const root = d3.hierarchy(buildNetworkTree(contactsData, mode))
                .sum((item) => item.value || 0)
                .sort((a, b) => b.value - a.value);
            d3.partition().size([2 * Math.PI, radius])(root);

            const arc = d3.arc()
                .startAngle((item) => item.x0 - Math.PI / 2)
                .endAngle((item) => item.x1 - Math.PI / 2)
                .padAngle(0.012)
                .padRadius(radius / 2)
                .innerRadius((item) => item.y0)
                .outerRadius((item) => Math.max(item.y0, item.y1 - 2));

            const svg = d3.select(networkContainer)
                .append('svg')
                .attr('viewBox', [-width / 2, -height / 2, width, height])
                .attr('role', 'img')
                .attr('aria-label', mode === 'role'
                    ? 'Network split by role, then industry'
                    : 'Network split by industry, then specialty');

            const slices = svg.append('g');
            const ring = root.descendants().filter((item) => item.depth > 0);
            const paths = slices.selectAll('path')
                .data(ring)
                .join('path')
                .attr('d', arc)
                .attr('fill', (item) => {
                    let ancestor = item;
                    while (ancestor.depth > 1) ancestor = ancestor.parent;
                    const color = d3.color(networkColor(ancestor.data.name)) || d3.color('#7eb6ff');
                    return item.depth === 1 ? color.formatHex() : color.brighter(0.65).formatHex();
                })
                .attr('stroke', '#12151f')
                .attr('stroke-width', 2)
                .style('cursor', 'pointer');

            paths.append('title')
                .text((item) => {
                    const parent = item.depth > 1 && item.parent ? `${item.parent.data.name} · ` : '';
                    return `${parent}${item.data.name}: ${item.value} contact${item.value === 1 ? '' : 's'}`;
                });

            slices.selectAll('text')
                .data(ring.filter((item) => (item.x1 - item.x0) > 0.28))
                .join('text')
                .attr('transform', (item) => {
                    const [x, y] = arc.centroid(item);
                    return `translate(${x},${y})`;
                })
                .attr('text-anchor', 'middle')
                .attr('dy', '0.35em')
                .attr('fill', '#f7f4ee')
                .attr('font-size', (item) => (item.depth === 1 ? 12 : 10))
                .attr('font-weight', 650)
                .style('pointer-events', 'none')
                .text((item) => {
                    const max = (item.x1 - item.x0) > 0.7 ? 18 : 12;
                    const name = item.data.name || '';
                    return name.length > max ? `${name.slice(0, max - 1)}…` : name;
                });

            const hole = root.y1 * 0.92;
            const center = svg.append('g').style('cursor', 'pointer');
            center.append('circle')
                .attr('r', hole)
                .attr('fill', '#12151f')
                .attr('stroke', 'rgba(255,255,255,0.14)');
            center.append('text')
                .attr('text-anchor', 'middle')
                .attr('dy', '-0.15em')
                .attr('fill', '#f5f7ff')
                .attr('font-size', '16px')
                .attr('font-weight', 700)
                .text('You');
            center.append('text')
                .attr('text-anchor', 'middle')
                .attr('dy', '1.25em')
                .attr('fill', 'rgba(235,240,255,0.62)')
                .attr('font-size', '12px')
                .text(`${contactsData.length} card${contactsData.length === 1 ? '' : 's'}`);

            function paintSelection() {
                paths.attr('opacity', (item) => {
                    if (!window.networkSelection) return 1;
                    return window.networkSelection === item ? 1 : 0.38;
                }).attr('stroke', (item) => (window.networkSelection === item ? '#f5f7ff' : '#12151f'));
            }

            paths.on('click', (event, item) => {
                event.stopPropagation();
                window.networkSelection = window.networkSelection === item ? null : item;
                renderNetworkSlice(window.networkSelection);
                paintSelection();
            });
            center.on('click', (event) => {
                event.stopPropagation();
                window.networkSelection = null;
                renderNetworkSlice(null);
                paintSelection();
            });
            svg.on('click', () => {
                window.networkSelection = null;
                renderNetworkSlice(null);
                paintSelection();
            });

            renderNetworkLegend(root.descendants());
            renderNetworkSlice(null);
            window.networkSelection = null;
            window.currentNetworkSvg = svg;
        } catch (error) {
            console.error('Error updating network visualization:', error);
            networkContainer.innerHTML = '<div class="network-empty">The industry map could not be drawn.</div>';
        }
    }

    if (!networkControlsBound) {
        networkControlsBound = true;
        document.getElementById('networkViewType')?.addEventListener('change', () => {
            window.networkSelection = null;
            updateNetworkVisualization();
        });
        document.getElementById('fullscreenNetworkBtn')?.addEventListener('click', toggleFullscreenNetwork);
        bindNetworkDesk();
    };

    // Drag function for nodes
    function drag(simulation) {
        function dragstarted(event, d) {
            if (!event.active) simulation.alphaTarget(0.3).restart();
            d.fx = d.x;
            d.fy = d.y;
        }

        function dragged(event, d) {
            d.fx = event.x;
            d.fy = event.y;
        }

        function dragended(event, d) {
            if (!event.active) simulation.alphaTarget(0);
            // Keep fixed position for user and group nodes
            if (d.id === "user" || d.isGroupNode) {
                return;
            }
            d.fx = null;
            d.fy = null;
        }
        
        return d3.drag()
            .on("start", dragstarted)
            .on("drag", dragged)
            .on("end", dragended);
    }

    // Helper function to extract industry from company or title
    function extractIndustry(company, title) {
        if (!company && !title) return "Unknown";
        
        const industries = [
            "Technology", "Finance", "Healthcare", "Education", 
            "Manufacturing", "Retail", "Media", "Legal", "Consulting",
            "Real Estate", "Construction", "Transportation", "Energy"
        ];
        
        const text = `${company || ""} ${title || ""}`.toLowerCase();
        
        // Check for industry keywords
        for (const industry of industries) {
            if (text.includes(industry.toLowerCase())) {
                return industry;
            }
        }
        
        // Default categorization based on common terms
        if (text.match(/tech|software|it|computer|data|digital|web|app|cloud/)) return "Technology";
        if (text.match(/bank|financ|invest|capital|asset|wealth|fund|insurance/)) return "Finance";
        if (text.match(/health|medical|hospital|clinic|pharma|doctor|care/)) return "Healthcare";
        if (text.match(/school|university|college|education|academic|teach/)) return "Education";
        if (text.match(/manufactur|product|factory|industrial/)) return "Manufacturing";
        if (text.match(/retail|shop|store|market|ecommerce|commerce/)) return "Retail";
        if (text.match(/media|news|publish|content|creative|design|market/)) return "Media";
        if (text.match(/law|legal|attorney|advocate|counsel/)) return "Legal";
        if (text.match(/consult|advisor|strategy/)) return "Consulting";
        
        return "Other";
    }

    // Helper function to extract location from address
    function extractLocation(address) {
        if (!address) return "Unknown";
        
        // Simple extraction of last part of address which is often city/state/country
        const parts = address.split(',');
        if (parts.length > 1) {
            return parts[parts.length - 1].trim();
        }
        
        return "Unknown";
    }

    // Function to toggle fullscreen network view
    function toggleFullscreenNetwork() {
        const container = document.getElementById('networkGraph')?.closest('.bg-white');
        if (!container) return;
        
        function handleResize() {
            if (container.classList.contains('fullscreen')) {
                updateNetworkVisualization();
            }
        }
        
        if (container.classList.contains('fullscreen')) {
            // Exit fullscreen
            container.classList.remove('fullscreen');
            container.style.position = '';
            container.style.top = '';
            container.style.left = '';
            container.style.width = '';
            container.style.height = '';
            container.style.zIndex = '';
            
            // Remove event listener
            window.removeEventListener('resize', handleResize);
            
            // Resize visualization
            updateNetworkVisualization();
        } else {
            // Enter fullscreen
            container.classList.add('fullscreen');
            container.style.position = 'fixed';
            container.style.top = '0';
            container.style.left = '0';
            container.style.width = '100vw';
            container.style.height = '100vh';
            container.style.zIndex = '9999';
            
            // Add event listener
            window.addEventListener('resize', handleResize);
            
            // Resize visualization
            updateNetworkVisualization();
        }
    }

    // Function to update network analytics
    let isUpdatingAnalytics = false;
    function updateNetworkAnalytics(groupedContacts) {
        if (isUpdatingAnalytics) return;
        isUpdatingAnalytics = true;
        
        try {
            updateDashboardMetrics();
            updateNetworkAssistantCopy();
            renderNetworkDesk();
        } finally {
            isUpdatingAnalytics = false;
        }
    }

    // Function to update dashboard metrics
    function updateDashboardMetrics() {
        const uniqueIndustries = new Set(contactsData.map(c => c.industry).filter(Boolean));
        const industryFilter = document.getElementById('filterByIndustry');
        if (!industryFilter) return;
        const currentValue = industryFilter.value;
        
        // Clear existing options except the first one
        while (industryFilter.options.length > 1) {
            industryFilter.remove(1);
        }
        
        // Add new options
        Array.from(uniqueIndustries).sort().forEach(industry => {
            const option = document.createElement('option');
            option.value = industry;
            option.textContent = industry;
            industryFilter.appendChild(option);
        });
        
        // Restore selected value if it still exists
        if (currentValue && uniqueIndustries.has(currentValue)) {
            industryFilter.value = currentValue;
        }

        updateTagFilterOptions();
        updateFollowUpHint();
        renderNetworkPulse();
    }

    // Function to update key insights
    function updateKeyInsights(groupedContacts) {
        const diversityScoreElement = document.getElementById('diversityScore');
        const connectionOpportunitiesElement = document.getElementById('connectionOpportunities');
        const networkingRecommendationElement = document.getElementById('networkingRecommendation');
        
        if (!contactsData || contactsData.length < 1) {
            diversityScoreElement.textContent = 'Save a card to see how your industries mix.';
            connectionOpportunitiesElement.textContent = 'Save a card to see where people cluster.';
            networkingRecommendationElement.textContent = 'Save a few cards for a recommendation.';
            return;
        }

        const industries = contactsData.map((contact) => displayIndustry(contact));
        const specialties = contactsData.map((contact) => `${displayIndustry(contact)} · ${displaySpecialty(contact)}`);
        const uniqueIndustries = new Set(industries);
        const industryCounts = {};
        industries.forEach((industry) => {
            industryCounts[industry] = (industryCounts[industry] || 0) + 1;
        });
        const specialtyCounts = {};
        specialties.forEach((specialty) => {
            specialtyCounts[specialty] = (specialtyCounts[specialty] || 0) + 1;
        });
        const sortedIndustries = Object.entries(industryCounts).sort((a, b) => b[1] - a[1]);
        const sortedSpecialties = Object.entries(specialtyCounts).sort((a, b) => b[1] - a[1]);
        const [topIndustry, topIndustryCount] = sortedIndustries[0];
        const industryShare = Math.round((topIndustryCount / contactsData.length) * 100);
        const [topSpecialty, topSpecialtyCount] = sortedSpecialties[0];

        diversityScoreElement.textContent = uniqueIndustries.size === 1
            ? `Every card is in ${topIndustry}.`
            : `${uniqueIndustries.size} industries. ${topIndustry} is the largest, at ${industryShare}%.`;

        connectionOpportunitiesElement.textContent = topSpecialtyCount > 1
            ? `${topSpecialtyCount} cards sit in ${topSpecialty}. That is the tightest cluster to reconnect with.`
            : `Specialties are spread out. ${topSpecialty} is one place to start.`;

        if (industryShare >= 70 && sortedIndustries.length > 1) {
            networkingRecommendationElement.textContent = `${topIndustry} covers most of the map. ${sortedIndustries[1][0]} is the next group to grow.`;
        } else if (uniqueIndustries.size >= 3) {
            networkingRecommendationElement.textContent = 'The mix already crosses several industries. Deepen the specialty you want more of.';
        } else {
            networkingRecommendationElement.textContent = `Add cards outside ${topIndustry} if you want a wider map.`;
        }
    }

    // Function to update action items
    function updateActionItems(groupedContacts) {
        const actionItemsContainer = document.getElementById('actionItems');
        const customActionItem = document.getElementById('customActionItem');
        
        if (!contactsData || contactsData.length < 3) {
            // Keep default action items for small networks
            return;
        }
        
        // Get company and industry data
        const companies = contactsData.filter(c => c.company).map(c => c.company);
        const companyCounts = {};
        companies.forEach(company => {
            companyCounts[company] = (companyCounts[company] || 0) + 1;
        });
        
        // Sort companies by count
        const sortedCompanies = Object.entries(companyCounts)
            .sort((a, b) => b[1] - a[1]);
        
        // Update custom action item based on network analysis
        if (customActionItem) {
            const actionTitle = document.createElement('h4');
            actionTitle.className = 'font-medium';
            
            const actionDescription = document.createElement('p');
            actionDescription.className = 'text-sm text-gray-600 mt-1';
            
            if (sortedCompanies.length > 0) {
                const [topCompany, count] = sortedCompanies[0];
                
                if (count > 2) {
                    // If user has multiple contacts at the same company
                    actionTitle.textContent = `Leverage Your ${topCompany} Network`;
                    actionDescription.textContent = `You have ${count} contacts at ${topCompany}. Consider organizing a group meeting to strengthen these connections.`;
                } else if (sortedCompanies.length > 3) {
                    // If user has contacts across many companies
                    actionTitle.textContent = 'Cross-Company Introductions';
                    actionDescription.textContent = `You have contacts across ${sortedCompanies.length} companies. Consider making strategic introductions between them.`;
                } else {
                    // Default action
                    actionTitle.textContent = 'Organize Your Contacts';
                    actionDescription.textContent = 'Group your contacts by company or industry for better organization and follow-up.';
                }
            } else {
                // Default action
                actionTitle.textContent = 'Add Company Information';
                actionDescription.textContent = 'Update your contacts with company information to get more personalized action items.';
            }
            
            // Clear previous content and add new content
            const actionContent = customActionItem.querySelector('div:last-child');
            if (actionContent) {
                actionContent.innerHTML = '';
                actionContent.appendChild(actionTitle);
                actionContent.appendChild(actionDescription);
            }
        }
    }

    // Function to update company distribution chart
    function updateCompanyDistributionChart(groupedContacts) {
        // Get the container element
        const companyChartContainer = document.getElementById('companyDistributionChart');
        const topCompaniesContainer = document.getElementById('topCompanies');
        
        if (!companyChartContainer) {
            return;
        }

        try {
            // Safely destroy existing chart if it exists
            if (window.companyDistributionChart) {
                try {
                    window.companyDistributionChart.destroy();
                } catch (e) {
                    console.log('Error destroying company chart:', e);
                }
                window.companyDistributionChart = null;
            }
            
            // If we don't have enough data, show a message instead (consistent with network visualization)
            if (contactsData.length < 1) {
                companyChartContainer.innerHTML = `
                    <div class="network-empty">Save a card to see specialties</div>
                `;
                if (topCompaniesContainer) topCompaniesContainer.innerHTML = '';
                
                return;
            }

            // Clear the container and create a new canvas element
            companyChartContainer.innerHTML = '';
            const canvas = document.createElement('canvas');
            canvas.id = 'companyDistChart';
            canvas.width = companyChartContainer.clientWidth || 300;
            canvas.height = companyChartContainer.clientHeight || 200;
            companyChartContainer.appendChild(canvas);
            
            // Get the 2D context from the new canvas
            const ctx = canvas.getContext('2d');
            
            const companies = contactsData.map((contact) => displaySpecialty(contact));
            if (!companies.length) {
                companyChartContainer.innerHTML = '<div class="network-empty">Save a card to see specialties</div>';
                if (topCompaniesContainer) topCompaniesContainer.innerHTML = '';
                return;
            }

            const companyCounts = {};
            companies.forEach(company => {
                companyCounts[company] = (companyCounts[company] || 0) + 1;
            });
            
            // Sort companies by count
            const sortedCompanies = Object.entries(companyCounts)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5); // Top 5 companies
            
            // Prepare chart data
            const chartData = {
                labels: sortedCompanies.map(([company]) => company),
                datasets: [{
                    label: 'Contacts',
                    data: sortedCompanies.map(([_, count]) => count),
                    backgroundColor: sortedCompanies.map(([name]) => networkColor(name)),
                    borderWidth: 0,
                    borderRadius: 8
                }]
            };
            
            // Check that Chart constructor exists
            if (typeof Chart === 'undefined') {
                console.error('Chart.js is not loaded');
                companyChartContainer.innerHTML = `
                    <div class="flex items-center justify-center h-64 text-red-500">
                        Chart library not available
                    </div>
                `;
                return;
            }
            
            // Create new chart instance
            window.companyDistributionChart = new Chart(ctx, {
                type: 'bar',
                data: chartData,
                options: {
                    indexAxis: 'y',
                    responsive: true,
                    maintainAspectRatio: false,
                    scales: {
                        x: {
                            beginAtZero: true,
                            ticks: { precision: 0, color: 'rgba(235,240,255,0.7)' },
                            grid: { color: 'rgba(255,255,255,0.06)' }
                        },
                        y: {
                            ticks: { color: 'rgba(235,240,255,0.78)' },
                            grid: { display: false }
                        }
                    },
                    plugins: {
                        legend: {
                            display: false
                        },
                        tooltip: {
                            callbacks: {
                                title: function(tooltipItems) {
                                    return tooltipItems[0].label;
                                },
                                label: function(context) {
                                    const count = context.parsed.x ?? context.parsed.y;
                                    return `${count} contact${count !== 1 ? 's' : ''}`;
                                }
                            }
                        }
                    }
                }
            });
            
            // Update top companies list if the container exists
            if (topCompaniesContainer) {
                topCompaniesContainer.innerHTML = '';
                
                if (sortedCompanies.length === 0) {
                    topCompaniesContainer.innerHTML = '<div class="text-center py-4 text-gray-500">No company data available</div>';
                    return;
                }
                
                // Add a header for the list
                const listContainer = document.createElement('div');
                listContainer.className = 'network-rank';
                topCompaniesContainer.appendChild(listContainer);
                sortedCompanies.forEach(([specialty, count], index) => {
                    const percentage = Math.round((count / companies.length) * 100);
                    const item = document.createElement('div');
                    item.className = 'network-rank__row';
                    item.innerHTML = `
                        <span class="network-rank__label">
                            <i class="network-rank__swatch" style="background:${chartData.datasets[0].backgroundColor[index]}"></i>
                            <span>${escapeHtml(specialty)}</span>
                        </span>
                        <span class="network-rank__meta">${count} · ${percentage}%</span>
                    `;
                    listContainer.appendChild(item);
                });
                const note = document.createElement('p');
                note.className = 'network-rank__note';
                note.textContent = `${sortedCompanies[0][0]} is the largest specialty, ${Math.round((sortedCompanies[0][1] / companies.length) * 100)}% of your cards.`;
                topCompaniesContainer.appendChild(note);
            }
        } catch (error) {
            console.error('Error updating company distribution chart:', error);
            // Show error message on the container element
            companyChartContainer.innerHTML = '<div class="flex items-center justify-center h-full"><p class="text-red-500">Error updating chart</p></div>';
        }
    }

    // Function to update industry insights chart
    function updateIndustryInsightsChart() {
        // Get the container element
        const industryChartContainer = document.getElementById('industryInsightsChart');
        const clusterStatsContainer = document.getElementById('clusterStats');
        
        if (!industryChartContainer) {
            return;
        }

        try {
            // Safely destroy existing chart if it exists
            if (window.industryInsightsChart) {
                try {
                    window.industryInsightsChart.destroy();
                } catch (e) {
                    console.log('Error destroying industry chart:', e);
                }
                window.industryInsightsChart = null;
            }
            
            // If we don't have enough data, show a message instead (consistent with network visualization)
            if (contactsData.length < 1) {
                industryChartContainer.innerHTML = '<div class="network-empty">Save a card to see industries</div>';
                if (clusterStatsContainer) clusterStatsContainer.innerHTML = '';
                
                return;
            }

            // Clear the container and create a new canvas element
            industryChartContainer.innerHTML = '';
            const canvas = document.createElement('canvas');
            canvas.id = 'industryDistChart';
            canvas.width = industryChartContainer.clientWidth || 300;
            canvas.height = industryChartContainer.clientHeight || 200;
            industryChartContainer.appendChild(canvas);
            
            // Get the 2D context from the new canvas
            const ctx = canvas.getContext('2d');
            
            // Extract industries from contacts
            const industries = contactsData.map((contact) => displayIndustry(contact));
            
            // Count industries
            const industryCounts = {};
            industries.forEach(industry => {
                industryCounts[industry] = (industryCounts[industry] || 0) + 1;
            });
            
            // Sort industries by count
            const sortedIndustries = Object.entries(industryCounts)
                .sort((a, b) => b[1] - a[1]);
            
            // Prepare chart data
            const chartData = {
                               labels: sortedIndustries.map(([industry]) => industry),
                datasets: [{
                    label: 'Contacts',
                    data: sortedIndustries.map(([_, count]) => count),
                    backgroundColor: sortedIndustries.map(([name]) => networkColor(name)),
                    borderColor: '#12151f',
                    borderWidth: 2
                }]
            };
            
            // Check that Chart constructor exists
            if (typeof Chart === 'undefined') {
                console.error('Chart.js is not loaded');
                industryChartContainer.innerHTML = `
                    <div class="flex items-center justify-center h-64 text-red-500">
                        Chart library not available

                    </div>
                `;
                return;
            }
            
            // Create new chart instance
            window.industryInsightsChart = new Chart(ctx, {
                type: 'doughnut',
                data: chartData,
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    cutout: '62%',
                    plugins: {
                        legend: {
                            position: 'bottom',
                            labels: {
                                boxWidth: 10,
                                color: 'rgba(235,240,255,0.78)',
                                font: { size: 11 }
                            }
                        },
                        tooltip: {
                            callbacks: {
                                label: function(context) {
                                    const label = context.label || '';
                                    const value = context.parsed || 0;
                                    const total = context.dataset.data.reduce((a, b) => a + b, 0);
                                    const percentage = Math.round((value / total) * 100);
                                    return `${label}: ${value} contacts (${percentage}%)`;
                                }
                            }
                        }
                    }
                }
            });
            
            // Update industry stats
            if (clusterStatsContainer) {
                clusterStatsContainer.innerHTML = '';
                
                // Add a header
                const total = industries.length;
                const list = document.createElement('div');
                list.className = 'network-rank';
                sortedIndustries.forEach(([industry, count], index) => {
                    const percentage = Math.round((count / total) * 100);
                    const row = document.createElement('div');
                    row.className = 'network-rank__row';
                    row.innerHTML = `
                        <span class="network-rank__label">
                            <i class="network-rank__swatch" style="background:${chartData.datasets[0].backgroundColor[index % chartData.datasets[0].backgroundColor.length]}"></i>
                            <span>${escapeHtml(industry)}</span>
                        </span>
                        <span class="network-rank__meta">${count} · ${percentage}%</span>
                    `;
                    list.appendChild(row);
                });
                clusterStatsContainer.appendChild(list);
                const insight = document.createElement('p');
                insight.className = 'network-rank__note';
                if (sortedIndustries.length > 1) {
                    insight.textContent = `${sortedIndustries[0][0]} leads at ${Math.round((sortedIndustries[0][1] / total) * 100)}%, with ${sortedIndustries[1][0]} next.`;
                } else if (sortedIndustries.length === 1) {
                    insight.textContent = `Every card is in ${sortedIndustries[0][0]}.`;
                }
                clusterStatsContainer.appendChild(insight);
            }
        } catch (error) {
            console.error('Error updating industry insights chart:', error);
            // Show error message on the container element
            industryChartContainer.innerHTML = '<div class="flex items-center justify-center h-full"><p class="text-red-500">Error updating chart</p></div>';
        }
    }

    // Helper function to update all visualizations and data displays
    function refreshAllVisualizations() {
        try {
            // Update contact list UI
            filterAndSortContacts();
            
            // Force immediate chart refreshs
            if (window.companyDistributionChart) {
                try {
                    window.companyDistributionChart.destroy();
                } catch (e) {
                    console.log('Error destroying company chart:', e);
                }
                window.companyDistributionChart = null;
            }
            
            if (window.industryInsightsChart) {
                try {
                    window.industryInsightsChart.destroy();
                } catch (e) {
                    console.log('Error destroying industry chart:', e);
                }
                window.industryInsightsChart = null;
            }
            
            // Update network components if we're on the network tab
            if (!networkContent.classList.contains('hidden')) {
                // Force stop any existing simulations
                if (window.currentSimulation) {
                    try {
                        window.currentSimulation.stop();
                    } catch (e) {
                        console.log('Error stopping simulation:', e);
                    }
                }
                
                try {
                    // Update the network visualization with fresh data
                    updateNetworkVisualization();
                } catch (error) {
                    console.error('Error updating network visualizations:', error);
                }
            }
            
            // Update dashboard metrics regardless of current tab
            try {
                updateDashboardMetrics();
            } catch (error) {
                console.error('Error updating dashboard metrics:', error);
            }
            
            // Explicitly update charts after a short delay
            setTimeout(() => {
                try {
                    updateCompanyDistributionChart();
                    updateIndustryInsightsChart();
                } catch (chartError) {
                    console.error('Error updating charts:', chartError);
                }
            }, 100);
        } catch (error) {
            console.error('Error refreshing visualizations:', error);
        }
    }

    function referralPublicUrl(id) {
        return `${window.location.origin}/r/${encodeURIComponent(id)}`;
    }

    function referralShareText(referral) {
        const contact = referral?.contact || {};
        const role = [contact.title, contact.company].filter(Boolean).join(' · ');
        const forLine = referral.forName ? ` for ${referral.forName}` : '';
        const from = referral.fromUsername ? `From @${referral.fromUsername}` : 'Folio referral';
        return [
            `${from}${forLine}:`,
            contact.name || contact.company || 'Business contact',
            role,
            contact.phone,
            contact.email,
            referral.note ? `Note: ${referral.note}` : '',
            referralPublicUrl(referral.id),
        ].filter(Boolean).join('\n');
    }

    function openReferModal(contact) {
        if (!userId) {
            showSignInModal();
            return;
        }
        referDraftContact = contact;
        const summary = document.getElementById('referContactSummary');
        const role = [contact.title, contact.company].filter(Boolean).join(' · ');
        if (summary) {
            summary.textContent = [contact.name || 'Unnamed contact', role].filter(Boolean).join(' — ');
        }
        const forName = document.getElementById('referForName');
        const note = document.getElementById('referNote');
        const toUser = document.getElementById('referToUsername');
        const err = document.getElementById('referError');
        if (forName) forName.value = '';
        if (note) note.value = '';
        if (toUser) toUser.value = '';
        err?.classList.add('hidden');
        document.getElementById('referModal')?.classList.remove('hidden');
    }

    function closeReferModal() {
        document.getElementById('referModal')?.classList.add('hidden');
        referDraftContact = null;
    }

    async function createReferralPayload(requireUsername = false) {
        if (!referDraftContact) throw new Error('Pick a contact first');
        const note = document.getElementById('referNote')?.value.trim() || '';
        const forName = document.getElementById('referForName')?.value.trim() || '';
        const toUsername = document.getElementById('referToUsername')?.value.trim().replace(/^@/, '') || '';
        if (!note) throw new Error('Add a short note about this referral');
        if (requireUsername && !toUsername) throw new Error('Enter a Folio username');
        const response = await fetch(`${API_URL}/referrals`, {
            method: 'POST',
            headers: authHeaders(),
            credentials: 'include',
            body: JSON.stringify({
                note,
                forName,
                toUsername: requireUsername || toUsername ? toUsername : '',
                contact: referDraftContact,
            }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Could not create referral');
        return data.referral;
    }

    async function shareReferralWhatsApp() {
        const err = document.getElementById('referError');
        err?.classList.add('hidden');
        try {
            const referral = await createReferralPayload(false);
            const text = encodeURIComponent(referralShareText(referral));
            window.open(`https://wa.me/?text=${text}`, '_blank', 'noopener');
            showToast('Referral ready for WhatsApp', 'success');
            closeReferModal();
        } catch (error) {
            if (err) {
                err.textContent = error.message || 'Could not create referral';
                err.classList.remove('hidden');
            }
        }
    }

    async function copyReferralLink() {
        const err = document.getElementById('referError');
        err?.classList.add('hidden');
        try {
            const referral = await createReferralPayload(false);
            await copyTextToClipboard(referralShareText(referral));
            showToast('Referral link copied', 'success');
            closeReferModal();
        } catch (error) {
            if (err) {
                err.textContent = error.message || 'Could not create referral';
                err.classList.remove('hidden');
            }
        }
    }

    async function sendReferralInApp(event) {
        event?.preventDefault?.();
        const err = document.getElementById('referError');
        err?.classList.add('hidden');
        try {
            const referral = await createReferralPayload(true);
            showToast(`Sent to @${referral.toUsername}`, 'success');
            closeReferModal();
            openReferralsBoard('given');
        } catch (error) {
            if (err) {
                err.textContent = error.message || 'Could not send referral';
                err.classList.remove('hidden');
            }
        }
    }

    function renderReferralsList() {
        const list = document.getElementById('referralsList');
        if (!list) return;
        const rows = referralsCache[referralsPane] || [];
        if (!rows.length) {
            list.innerHTML = `<p class="hero-sub" style="margin:18px 0 0;">No ${referralsPane} referrals yet.</p>`;
            return;
        }
        list.innerHTML = '';
        rows.forEach((item) => {
            const contact = item.contact || {};
            const role = [contact.title, contact.company].filter(Boolean).join(' · ');
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'referral-card';
            btn.innerHTML = `
                <div class="referral-card__top">
                    <h4 class="referral-card__name">${escapeHtml(contact.name || contact.company || 'Referral')}</h4>
                    <span class="referral-status">${escapeHtml(item.status || 'sent')}</span>
                </div>
                <p class="referral-card__meta">${escapeHtml([
                    role,
                    referralsPane === 'given'
                        ? (item.toUsername ? `to @${item.toUsername}` : 'shared link')
                        : (item.fromUsername ? `from @${item.fromUsername}` : ''),
                    item.forName ? `for ${item.forName}` : '',
                ].filter(Boolean).join(' · '))}</p>
                ${item.note ? `<p class="referral-card__note">${escapeHtml(item.note)}</p>` : ''}
            `;
            btn.addEventListener('click', () => openReferralPublic(item.id, item));
            list.appendChild(btn);
        });
    }

    async function loadReferralsBoard(tab = 'received') {
        if (!userId) {
            showSignInModal();
            return;
        }
        referralsPane = tab === 'given' ? 'given' : 'received';
        document.querySelectorAll('[data-ref-tab]').forEach((el) => {
            const active = el.getAttribute('data-ref-tab') === referralsPane;
            el.classList.toggle('is-active', active);
            el.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        const list = document.getElementById('referralsList');
        if (list) list.innerHTML = '<p class="hero-sub">Loading…</p>';
        try {
            const response = await fetch(`${API_URL}/referrals`, {
                headers: authHeaders(),
                credentials: 'include',
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || 'Could not load referrals');
            referralsCache = {
                given: Array.isArray(data.given) ? data.given : [],
                received: Array.isArray(data.received) ? data.received : [],
            };
            renderReferralsList();
        } catch (error) {
            if (list) list.innerHTML = `<p class="hero-sub">${escapeHtml(error.message || 'Could not load referrals')}</p>`;
        }
    }

    function openReferralsBoard(tab = 'received') {
        referralsPane = tab === 'given' ? 'given' : 'received';
        switchToTab('referrals');
    }

    function closeReferralsBoard() {
        // Referrals now live in the main dashboard tab.
    }

    function closeReferralPublic(replaceUrl = false) {
        const view = document.getElementById('referralPublicView');
        view?.classList.add('hidden');
        view?.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('contact-detail-open');
        if (window.location.pathname.startsWith('/r/')) {
            if (replaceUrl) history.replaceState({}, '', '/');
            else history.pushState({}, '', '/');
        }
    }

    async function claimReferral(referralId) {
        if (!userId) {
            showSignInModal();
            return;
        }
        const response = await fetch(`${API_URL}/referrals/${encodeURIComponent(referralId)}/claim`, {
            method: 'POST',
            headers: authHeaders(),
            credentials: 'include',
            body: JSON.stringify({}),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Could not save referral');
        if (data.contact) {
            const normalized = normalizeSavedCard(data.contact);
            const idx = contactsData.findIndex((item) => item.cardId === normalized.cardId);
            if (idx >= 0) contactsData[idx] = normalized;
            else contactsData.unshift(normalized);
            filterAndSortContacts();
        }
        showToast('Saved to your Folio', 'success');
        return data;
    }

    async function openReferralPublic(referralId, preloaded = null) {
        const view = document.getElementById('referralPublicView');
        const body = document.getElementById('referralPublicBody');
        if (!view || !body) return;
        body.innerHTML = '<p class="hero-sub">Loading referral…</p>';
        view.classList.remove('hidden');
        view.setAttribute('aria-hidden', 'false');
        document.body.classList.add('contact-detail-open');
        if (!window.location.pathname.startsWith(`/r/${referralId}`)) {
            history.pushState({ folioReferral: referralId }, '', `/r/${encodeURIComponent(referralId)}`);
        }
        try {
            let referral = preloaded;
            if (!referral) {
                const response = await fetch(`${API_URL}/referrals/${encodeURIComponent(referralId)}`, {
                    headers: authHeaders(),
                    credentials: 'include',
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(data.error || 'Referral not found');
                referral = data.referral;
            }
            const contact = referral.contact || {};
            const role = [contact.title, contact.company].filter(Boolean).join(' · ');
            body.innerHTML = `
                <p class="hero-sub" style="margin:0 0 8px;">${escapeHtml(referral.fromUsername ? `From @${referral.fromUsername}` : 'Folio referral')}${referral.forName ? escapeHtml(` · for ${referral.forName}`) : ''}</p>
                <h2 style="margin:0 0 6px;color:#f5f7ff;">${escapeHtml(contact.name || contact.company || 'Business')}</h2>
                ${role ? `<p class="hero-sub" style="margin:0 0 10px;">${escapeHtml(role)}</p>` : ''}
                <div class="referral-public__note">${escapeHtml(referral.note || 'No note')}</div>
                <div class="referral-public__actions">
                    ${contact.phone ? `<a class="btn-luxury" href="tel:${encodeURIComponent(contact.phone)}"><span>Call</span></a>` : ''}
                    ${contact.phone ? `<a class="chip-btn" target="_blank" rel="noopener" href="https://wa.me/${encodeURIComponent(String(contact.phone).replace(/[^\d+]/g, ''))}">WhatsApp them</a>` : ''}
                    <button type="button" class="btn-luxury" id="referralClaimBtn"><span>Save to my Folio</span></button>
                    <button type="button" class="chip-btn" id="referralCloseStatusBtn">Mark closed</button>
                </div>
            `;
            body.querySelector('#referralClaimBtn')?.addEventListener('click', async () => {
                try {
                    await claimReferral(referral.id);
                    closeReferralPublic(true);
                    switchToTab('contacts');
                } catch (error) {
                    showToast(error.message || 'Could not save', 'error');
                }
            });
            body.querySelector('#referralCloseStatusBtn')?.addEventListener('click', async () => {
                if (!userId) {
                    showSignInModal();
                    return;
                }
                try {
                    const response = await fetch(`${API_URL}/referrals/${encodeURIComponent(referral.id)}`, {
                        method: 'PUT',
                        headers: authHeaders(),
                        credentials: 'include',
                        body: JSON.stringify({ status: 'closed' }),
                    });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(data.error || 'Could not update');
                    showToast('Marked closed', 'success');
                } catch (error) {
                    showToast(error.message || 'Could not update', 'error');
                }
            });
        } catch (error) {
            body.innerHTML = `<p class="hero-sub">${escapeHtml(error.message || 'Referral not found')}</p>`;
        }
    }

    function maybeOpenReferralFromPath() {
        const match = window.location.pathname.match(/^\/r\/([^/]+)\/?$/);
        if (!match) return;
        openReferralPublic(decodeURIComponent(match[1]));
    }

    document.getElementById('closeReferModal')?.addEventListener('click', closeReferModal);
    document.getElementById('referModal')?.addEventListener('click', (event) => {
        if (event.target?.id === 'referModal') closeReferModal();
    });
    document.getElementById('referWhatsAppBtn')?.addEventListener('click', shareReferralWhatsApp);
    document.getElementById('referCopyBtn')?.addEventListener('click', copyReferralLink);
    document.getElementById('referForm')?.addEventListener('submit', sendReferralInApp);
    document.getElementById('referralsMenuBtn')?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeAccountMenu();
        openReferralsBoard('received');
    });
    document.getElementById('closeReferralPublic')?.addEventListener('click', () => closeReferralPublic(true));
    document.querySelectorAll('[data-ref-tab]').forEach((el) => {
        el.addEventListener('click', () => {
            referralsPane = el.getAttribute('data-ref-tab') === 'given' ? 'given' : 'received';
            document.querySelectorAll('[data-ref-tab]').forEach((btn) => {
                const active = btn === el;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-selected', active ? 'true' : 'false');
            });
            renderReferralsList();
        });
    });

    function formatBytes(n) {
        const value = Number(n) || 0;
        if (value < 1024) return `${value} B`;
        if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
        return `${(value / (1024 * 1024)).toFixed(1)} MB`;
    }

    function renderAdminStats(stats) {
        const el = document.getElementById('adminStats');
        if (!el) return;
        const items = [
            ['Users', stats.users || 0],
            ['Contacts', stats.contacts || 0],
            ['Images', stats.cardImages || 0],
            ['Image storage', formatBytes(stats.imageBytes || 0)],
            ['Referrals', stats.referrals || 0],
        ];
        el.innerHTML = items.map(([label, value]) => `
            <div class="admin-stat">
                <span class="admin-stat__value">${escapeHtml(String(value))}</span>
                <span class="admin-stat__label">${escapeHtml(label)}</span>
            </div>
        `).join('');
    }

    function adminContactKey(contact) {
        return `${contact?.userId || ''}::${contact?.cardId || ''}`;
    }

    function adminContactHaystack(contact) {
        const tags = Array.isArray(contact?.tags) ? contact.tags.join(' ') : (contact?.tags || '');
        return [
            contact?.name, contact?.title, contact?.company, contact?.department,
            contact?.phone, contact?.email, contact?.website, contact?.address,
            contact?.industry, contact?.specialty, contact?.notes, tags,
            contact?.ownerUsername, contact?.ownerEmail, contact?.followUpDate,
        ].join(' ').toLowerCase();
    }

    function fillAdminSelect(select, values, allLabel) {
        if (!select) return;
        const current = select.value;
        select.innerHTML = `<option value="">${escapeHtml(allLabel)}</option>`;
        values.forEach((value) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = value;
            select.appendChild(option);
        });
        if (current && values.includes(current)) select.value = current;
    }

    function refreshAdminFilterOptions() {
        const industries = [...new Set(adminContactsCache.map((c) => (c.industry || '').trim() || 'Uncategorized'))]
            .sort((a, b) => a.localeCompare(b));
        const specialties = [...new Set(adminContactsCache.map((c) => (c.specialty || '').trim()).filter(Boolean))]
            .sort((a, b) => a.localeCompare(b));
        fillAdminSelect(document.getElementById('adminFilterIndustry'), industries, 'All categories');
        fillAdminSelect(document.getElementById('adminFilterSpecialty'), specialties, 'All specialties');
        const userSelect = document.getElementById('adminFilterUser');
        if (userSelect) {
            const current = userSelect.value;
            userSelect.innerHTML = '<option value="">All users</option>';
            adminUsersCache.forEach((user) => {
                const option = document.createElement('option');
                option.value = user.id;
                option.textContent = `@${user.username || 'user'}${user.email ? ` · ${user.email}` : ''}`;
                userSelect.appendChild(option);
            });
            if (current && adminUsersCache.some((user) => user.id === current)) userSelect.value = current;
        }
    }

    function adminFiltersActive() {
        return Boolean(
            (document.getElementById('adminContactSearch')?.value || '').trim()
            || document.getElementById('adminFilterIndustry')?.value
            || document.getElementById('adminFilterSpecialty')?.value
            || document.getElementById('adminFilterUser')?.value
        );
    }

    function getFilteredAdminContacts() {
        const query = (document.getElementById('adminContactSearch')?.value || '').trim().toLowerCase();
        const industry = document.getElementById('adminFilterIndustry')?.value || '';
        const specialty = document.getElementById('adminFilterSpecialty')?.value || '';
        const ownerId = document.getElementById('adminFilterUser')?.value || '';
        const sortValue = document.getElementById('adminSortContacts')?.value || 'dateDesc';
        const filtered = adminContactsCache.filter((contact) => {
            if (industry && ((contact.industry || '').trim() || 'Uncategorized') !== industry) return false;
            if (specialty && (contact.specialty || '') !== specialty) return false;
            if (ownerId && contact.userId !== ownerId) return false;
            if (query && !adminContactHaystack(contact).includes(query)) return false;
            return true;
        });
        filtered.sort((a, b) => {
            if (sortValue === 'nameAsc') return String(a.name || '').localeCompare(String(b.name || ''));
            if (sortValue === 'companyAsc') return String(a.company || '').localeCompare(String(b.company || ''));
            if (sortValue === 'ownerAsc') return String(a.ownerUsername || '').localeCompare(String(b.ownerUsername || ''));
            const aDate = String(a.dateAdded || '');
            const bDate = String(b.dateAdded || '');
            return sortValue === 'dateAsc' ? aDate.localeCompare(bDate) : bDate.localeCompare(aDate);
        });
        return filtered;
    }

    function adminDetailValue(value) {
        const text = Array.isArray(value) ? value.filter(Boolean).join(', ') : String(value || '').trim();
        return text || '—';
    }

    function renderAdminContactDetail(contact) {
        const panel = document.getElementById('adminContactDetail');
        const title = document.getElementById('adminContactDetailTitle');
        const body = document.getElementById('adminContactDetailBody');
        const layout = document.querySelector('.admin-contacts-layout');
        if (!panel || !body) return;
        if (!contact) {
            panel.classList.add('hidden');
            layout?.classList.remove('has-detail');
            adminSelectedContactKey = null;
            return;
        }
        adminSelectedContactKey = adminContactKey(contact);
        panel.classList.remove('hidden');
        layout?.classList.add('has-detail');
        if (title) title.textContent = contact.name || 'Contact details';
        const photos = [];
        if (contact.userId && contact.cardId) {
            photos.push(`<img src="${API_URL}/admin/images/${encodeURIComponent(contact.userId)}/${encodeURIComponent(contact.cardId)}" alt="Front of ${escapeHtml(contact.name || 'card')}">`);
            if (contact.hasBackImage) {
                photos.push(`<img src="${API_URL}/admin/images/${encodeURIComponent(contact.userId)}/${encodeURIComponent(contact.cardId)}?side=back" alt="Back of ${escapeHtml(contact.name || 'card')}">`);
            }
        }
        const rows = [
            ['Owner', contact.ownerUsername ? `@${contact.ownerUsername}` : '—'],
            ['Owner email', contact.ownerEmail],
            ['Name', contact.name],
            ['Title', contact.title],
            ['Company', contact.company],
            ['Department', contact.department],
            ['Category', contact.industry],
            ['Specialty', contact.specialty],
            ['Phone', contact.phone],
            ['Email', contact.email],
            ['Website', contact.website],
            ['Address', contact.address],
            ['Tags', contact.tags],
            ['Notes', contact.notes],
            ['Follow-up', contact.followUpDate],
            ['Date added', contact.dateAdded],
            ['Card ID', contact.cardId],
        ];
        body.innerHTML = `
            ${photos.length ? `<div class="admin-contact-photos">${photos.join('')}</div>` : ''}
            <div class="admin-detail-grid">
                ${rows.map(([label, value]) => `
                    <div class="admin-detail-row">
                        <span>${escapeHtml(label)}</span>
                        <strong>${escapeHtml(adminDetailValue(value))}</strong>
                    </div>
                `).join('')}
            </div>
        `;
        body.querySelectorAll('img').forEach((img) => {
            img.addEventListener('error', () => img.remove());
        });
    }

    function renderAdminContacts() {
        const list = document.getElementById('adminContactsList');
        const countEl = document.getElementById('adminContactsCount');
        const clearBtn = document.getElementById('adminClearFilters');
        if (!list) return;
        const contacts = getFilteredAdminContacts();
        if (countEl) {
            countEl.textContent = `${contacts.length} of ${adminContactsCache.length} contact${adminContactsCache.length === 1 ? '' : 's'}`;
        }
        clearBtn?.classList.toggle('hidden', !adminFiltersActive());
        if (!adminContactsCache.length) {
            list.innerHTML = '<p class="hero-sub">No contacts saved yet.</p>';
            renderAdminContactDetail(null);
            return;
        }
        if (!contacts.length) {
            list.innerHTML = '<p class="hero-sub">No contacts match this search or category.</p>';
            renderAdminContactDetail(null);
            return;
        }
        list.innerHTML = contacts.map((contact) => {
            const key = adminContactKey(contact);
            const category = [contact.industry, contact.specialty].filter(Boolean).join(' · ') || 'Uncategorized';
            const role = [contact.title, contact.company].filter(Boolean).join(' · ') || 'No title or company';
            return `
                <button type="button" class="admin-contact-card${key === adminSelectedContactKey ? ' is-active' : ''}" data-admin-contact="${escapeHtml(key)}">
                    <div class="admin-contact-card__top">
                        <div>
                            <p class="admin-contact-card__name">${escapeHtml(contact.name || 'Unnamed contact')}</p>
                            <p class="admin-contact-card__meta">${escapeHtml(role)}</p>
                            <p class="admin-contact-card__owner">@${escapeHtml(contact.ownerUsername || 'user')} · ${escapeHtml(contact.phone || contact.email || 'No phone or email')}</p>
                        </div>
                        <span class="admin-chip">${escapeHtml(category)}</span>
                    </div>
                </button>
            `;
        }).join('');
        list.querySelectorAll('[data-admin-contact]').forEach((node) => {
            node.addEventListener('click', () => {
                const key = node.getAttribute('data-admin-contact');
                const contact = adminContactsCache.find((row) => adminContactKey(row) === key);
                renderAdminContactDetail(contact || null);
                renderAdminContacts();
            });
        });
        if (adminSelectedContactKey) {
            const selected = contacts.find((row) => adminContactKey(row) === adminSelectedContactKey);
            renderAdminContactDetail(selected || null);
        }
    }

    function renderAdminUsers(users) {
        const el = document.getElementById('adminUsers');
        if (!el) return;
        if (Array.isArray(users)) adminUsersCache = users;
        const query = (document.getElementById('adminUserSearch')?.value || '').trim().toLowerCase();
        const visible = adminUsersCache.filter((user) => {
            if (!query) return true;
            return `${user.username || ''} ${user.email || ''}`.toLowerCase().includes(query);
        });
        if (!adminUsersCache.length) {
            el.innerHTML = '<p class="hero-sub">No users yet.</p>';
            return;
        }
        if (!visible.length) {
            el.innerHTML = '<p class="hero-sub">No users match that search.</p>';
            return;
        }
        el.innerHTML = `
            <div class="admin-table-wrap">
                <table class="admin-table">
                    <thead>
                        <tr>
                            <th>User</th>
                            <th>Email</th>
                            <th>Cards</th>
                            <th>Images</th>
                            <th>Refs</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${visible.map((user) => `
                            <tr data-admin-user="${escapeHtml(user.id)}">
                                <td>
                                    <button type="button" class="admin-user-link" data-admin-user="${escapeHtml(user.id)}">
                                        @${escapeHtml(user.username || 'user')}
                                    </button>
                                </td>
                                <td>${escapeHtml(user.email || '—')}</td>
                                <td>${escapeHtml(String(user.contactCount || 0))}</td>
                                <td>${escapeHtml(String(user.imageCount || 0))}</td>
                                <td>${escapeHtml(String((user.referralsGiven || 0) + (user.referralsReceived || 0)))}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        `;
        el.querySelectorAll('[data-admin-user]').forEach((node) => {
            node.addEventListener('click', () => {
                const id = node.getAttribute('data-admin-user');
                if (!id) return;
                const userSelect = document.getElementById('adminFilterUser');
                if (userSelect) userSelect.value = id;
                renderAdminContacts();
                openAdminUserDetail(id);
            });
        });
    }

    function renderAdminNetwork(network) {
        const el = document.getElementById('adminNetwork');
        if (!el) return;
        const industries = network?.industries || [];
        const companies = network?.companies || [];
        el.innerHTML = `
            <p class="hero-sub" style="margin:0 0 12px;">
                ${escapeHtml(String(network?.totalContacts || 0))} contacts ·
                ${escapeHtml(String(network?.uniqueIndustries || 0))} industries ·
                ${escapeHtml(String(network?.uniqueCompanies || 0))} companies
            </p>
            <div class="admin-rollup">
                <div>
                    <h4 class="admin-rollup__title">Top categories</h4>
                    <ul class="admin-rollup__list">
                        ${industries.slice(0, 12).map((row) => `
                            <li>
                                <button type="button" class="admin-rollup__btn" data-admin-industry="${escapeHtml(row.name)}">
                                    <span>${escapeHtml(row.name)}</span><strong>${escapeHtml(String(row.count))}</strong>
                                </button>
                            </li>
                        `).join('') || '<li>No data</li>'}
                    </ul>
                </div>
                <div>
                    <h4 class="admin-rollup__title">Top companies</h4>
                    <ul class="admin-rollup__list">
                        ${companies.slice(0, 12).map((row) => `
                            <li>
                                <button type="button" class="admin-rollup__btn" data-admin-company="${escapeHtml(row.name)}">
                                    <span>${escapeHtml(row.name)}</span><strong>${escapeHtml(String(row.count))}</strong>
                                </button>
                            </li>
                        `).join('') || '<li>No data</li>'}
                    </ul>
                </div>
            </div>
        `;
        el.querySelectorAll('[data-admin-industry]').forEach((node) => {
            node.addEventListener('click', () => {
                const select = document.getElementById('adminFilterIndustry');
                if (select) select.value = node.getAttribute('data-admin-industry') || '';
                renderAdminContacts();
                document.getElementById('adminContactsList')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
        });
        el.querySelectorAll('[data-admin-company]').forEach((node) => {
            node.addEventListener('click', () => {
                const search = document.getElementById('adminContactSearch');
                if (search) search.value = node.getAttribute('data-admin-company') || '';
                renderAdminContacts();
                document.getElementById('adminContactsList')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
        });
    }

    async function loadAdminDashboard() {
        if (!isAdminUser) return;
        const statsEl = document.getElementById('adminStats');
        const usersEl = document.getElementById('adminUsers');
        const networkEl = document.getElementById('adminNetwork');
        const contactsEl = document.getElementById('adminContactsList');
        if (statsEl) statsEl.innerHTML = '<p class="hero-sub">Loading…</p>';
        if (usersEl) usersEl.innerHTML = '<p class="hero-sub">Loading…</p>';
        if (networkEl) networkEl.innerHTML = '<p class="hero-sub">Loading…</p>';
        if (contactsEl) contactsEl.innerHTML = '<p class="hero-sub">Loading contacts…</p>';
        try {
            const [statsRes, usersRes, networkRes, contactsRes] = await Promise.all([
                fetch(`${API_URL}/admin/stats`, { headers: authHeaders(), credentials: 'include' }),
                fetch(`${API_URL}/admin/users`, { headers: authHeaders(), credentials: 'include' }),
                fetch(`${API_URL}/admin/network`, { headers: authHeaders(), credentials: 'include' }),
                fetch(`${API_URL}/admin/contacts`, { headers: authHeaders(), credentials: 'include' }),
            ]);
            if ([statsRes, usersRes, networkRes, contactsRes].some((res) => res.status === 403)) {
                isAdminUser = false;
                updateAdminNavVisibility();
                showToast('Admin access required', 'error');
                switchToTab('scan');
                return;
            }
            const statsData = await statsRes.json().catch(() => ({}));
            const usersData = await usersRes.json().catch(() => ({}));
            const networkData = await networkRes.json().catch(() => ({}));
            const contactsDataResp = await contactsRes.json().catch(() => ({}));
            if (!statsRes.ok) throw new Error(statsData.error || 'Could not load admin stats');
            if (!usersRes.ok) throw new Error(usersData.error || 'Could not load users');
            if (!networkRes.ok) throw new Error(networkData.error || 'Could not load network');
            if (!contactsRes.ok) throw new Error(contactsDataResp.error || 'Could not load contacts');
            adminContactsCache = Array.isArray(contactsDataResp.contacts) ? contactsDataResp.contacts : [];
            renderAdminStats(statsData.stats || {});
            renderAdminUsers(usersData.users || []);
            refreshAdminFilterOptions();
            renderAdminNetwork(networkData.network || {});
            renderAdminContacts();
        } catch (error) {
            if (statsEl) statsEl.innerHTML = `<p class="hero-sub">${escapeHtml(error.message || 'Failed to load')}</p>`;
            if (usersEl) usersEl.innerHTML = '';
            if (networkEl) networkEl.innerHTML = '';
            if (contactsEl) contactsEl.innerHTML = `<p class="hero-sub">${escapeHtml(error.message || 'Could not load contacts')}</p>`;
        }
    }

    async function openAdminUserDetail(targetUserId) {
        const detail = document.getElementById('adminDetail');
        const title = document.getElementById('adminDetailTitle');
        const body = document.getElementById('adminDetailBody');
        if (!detail || !body) return;
        adminSelectedUserId = targetUserId;
        const user = adminUsersCache.find((row) => row.id === targetUserId);
        if (title) {
            title.textContent = user
                ? `@${user.username || 'user'} · ${user.email || 'no email'}`
                : 'User detail';
        }
        detail.classList.remove('hidden');
        body.innerHTML = '<p class="hero-sub">Loading referrals…</p>';
        try {
            const referralsRes = await fetch(`${API_URL}/admin/users/${encodeURIComponent(targetUserId)}/referrals`, {
                headers: authHeaders(),
                credentials: 'include',
            });
            const referralsDataResp = await referralsRes.json().catch(() => ({}));
            if (!referralsRes.ok) throw new Error(referralsDataResp.error || 'Could not load referrals');
            const referrals = referralsDataResp.referrals || [];
            const ownedCount = adminContactsCache.filter((contact) => contact.userId === targetUserId).length;
            body.innerHTML = `
                <p class="hero-sub">${escapeHtml(String(ownedCount))} contact${ownedCount === 1 ? '' : 's'} from this user ${ownedCount === 1 ? 'is' : 'are'} shown in All contacts above.</p>
                <h4 class="admin-detail__section">Referrals (${referrals.length})</h4>
                <div class="admin-table-wrap">
                    <table class="admin-table admin-table--dense">
                        <thead>
                            <tr>
                                <th>From</th>
                                <th>To</th>
                                <th>Contact</th>
                                <th>Note</th>
                                <th>Status</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${referrals.map((r) => `
                                <tr>
                                    <td>@${escapeHtml(r.fromUsername || '—')}</td>
                                    <td>@${escapeHtml(r.toUsername || '—')}</td>
                                    <td>${escapeHtml(r.contact?.name || r.contact?.company || '—')}<div class="admin-muted">${escapeHtml(r.contact?.phone || '')}</div></td>
                                    <td>${escapeHtml(r.note || '')}</td>
                                    <td>${escapeHtml(r.status || '')}</td>
                                </tr>
                            `).join('') || '<tr><td colspan="5">No referrals</td></tr>'}
                        </tbody>
                    </table>
                </div>
            `;
        } catch (error) {
            body.innerHTML = `<p class="hero-sub">${escapeHtml(error.message || 'Could not load user detail')}</p>`;
        }
    }

    document.getElementById('adminDetailClose')?.addEventListener('click', () => {
        document.getElementById('adminDetail')?.classList.add('hidden');
        adminSelectedUserId = null;
    });
    document.getElementById('adminContactDetailClose')?.addEventListener('click', () => {
        renderAdminContactDetail(null);
        renderAdminContacts();
    });
    ['adminContactSearch', 'adminUserSearch'].forEach((id) => {
        document.getElementById(id)?.addEventListener('input', () => {
            if (id === 'adminUserSearch') renderAdminUsers();
            else renderAdminContacts();
        });
    });
    ['adminFilterIndustry', 'adminFilterSpecialty', 'adminFilterUser', 'adminSortContacts'].forEach((id) => {
        document.getElementById(id)?.addEventListener('change', () => renderAdminContacts());
    });
    document.getElementById('adminClearFilters')?.addEventListener('click', () => {
        const search = document.getElementById('adminContactSearch');
        if (search) search.value = '';
        ['adminFilterIndustry', 'adminFilterSpecialty', 'adminFilterUser'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        renderAdminContacts();
    });

    // Initialize the application
    async function initializeApp() {
        if (initializeAppPromise) return initializeAppPromise;
        initializeAppPromise = (async () => {
            try {
                setBootStatus(hasStoredSessionHint()
                    ? 'Restoring your session…'
                    : 'Preparing Folio…');

                // Optimistic restore from local cache so refresh never flashes the login screen.
                const cachedUser = readCachedAuthUser();
                const cachedToken = getAuthToken();
                if (cachedUser?.id && cachedToken) {
                    applyAuthUser(cachedUser, cachedToken);
                    hideSignInModal();
                    scanTab?.classList.add('tab-active');
                    scanContent?.classList.remove('hidden');
                }

                const authenticated = await isAuthenticated();

                if (authenticated) {
                    hideSignInModal();
                    scanTab.classList.add('tab-active');
                    scanContent.classList.remove('hidden');
                    setBootStatus('Welcome back');
                    loadContacts()
                        .then(() => restoreContactAfterPhoneSave())
                        .catch((error) => {
                            console.error('Error loading contacts during initialization:', error);
                        });
                } else {
                    setBootStatus('Ready to sign in');
                    updateHeaderAuth(null);
                    if (!window.location.pathname.startsWith('/r/')) {
                        showSignInModal();
                    }
                }
            } catch (error) {
                console.error('Error during initialization:', error);
                if (!userId && !window.location.pathname.startsWith('/r/')) showSignInModal();
            } finally {
                authReady = true;
                dismissBootSplash();
                maybeOpenReferralFromPath();
            }
        })();
        return initializeAppPromise;
    }

    // Initialize the app when DOM is loaded
    initializeApp();

    // Delete All Modal Event Listeners
    deleteAllBtn.addEventListener('click', () => {
        deleteAllModal.classList.remove('hidden');
    });

    cancelDeleteAllBtn.addEventListener('click', () => {
        deleteAllModal.classList.add('hidden');
    });

    // Update confirmDeleteAllBtn click handler
    confirmDeleteAllBtn.addEventListener('click', async () => {
        if (!userId) {
            console.error('No userId available');
            showToast('Please sign in to delete contacts', 'error');
            return;
        }

        try {
            const response = await fetch(`${API_URL}/contacts`, {
                method: 'DELETE',
                headers: authHeaders(),
                body: JSON.stringify({ userId: userId })
            });
                    
            if (!response.ok) {
                throw new Error('Failed to delete all contacts');
            }

            const result = await response.json();
            console.log('Delete All Response:', result);

            // Clear local contacts data
            contactsData = [];
            await cacheContactsSnapshot([]);
            
            // Update UI and visualizations
            refreshAllVisualizations();
            
            // Force update network charts
            if (!networkContent.classList.contains('hidden')) {
                // Force recreation of charts
                updateCompanyDistributionChart();
                updateIndustryInsightsChart();
            }
            
            // Hide modal
            deleteAllModal.classList.add('hidden');

            showToast('All contacts deleted successfully', 'success');
        } catch (error) {
            console.error('Error deleting all contacts:', error);
            showToast('Failed to delete all contacts', 'error');
        }
    });

    // Add delete confirmation modal HTML after the deleteAllModal
    const deleteContactModal = document.createElement('div');
    deleteContactModal.id = 'deleteContactModal';
    deleteContactModal.className = 'modal-overlay hidden';
    deleteContactModal.innerHTML = `
        <div class="modal-content sheet">
            <div class="sheet-body" style="text-align:center;">
                <h3 style="margin-bottom:8px;">Delete Contact</h3>
                <p style="color:var(--muted);margin:0 0 20px;">Are you sure you want to delete this contact? This cannot be undone.</p>
                <div style="display:flex;gap:10px;">
                    <button id="cancelDeleteContact" class="btn-secondary" style="flex:1;" type="button">Cancel</button>
                    <button id="confirmDeleteContact" class="btn-luxury btn-luxury--danger" style="flex:1.2;" type="button">
                        <span class="btn-luxury__disc">
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                        </span>
                        <span>Delete</span>
                    </button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(deleteContactModal);

    // Add event listeners for delete contact modal
    document.getElementById('confirmDeleteContact').addEventListener('click', async () => {
        const cardId = deleteContactModal.dataset.cardId;
        if (!cardId) return;

        try {
            const response = await fetch(`${API_URL}/contacts/${cardId}?userId=${encodeURIComponent(userId)}`, {
                method: 'DELETE',
                headers: authHeaders(),
            });

            if (!response.ok) {
                throw new Error('Failed to delete contact');
            }

            // Update local data immediately
            contactsData = contactsData.filter(contact => contact.cardId !== cardId);
            
            // Hide modal first for better responsiveness
            deleteContactModal.classList.add('hidden');
            
            // Show toast to provide feedback
            showToast('Contact deleted successfully', 'success');
            
            // Force immediate refresh of all visualizations
            // First destroy existing charts
            if (window.companyDistributionChart) {
                try {
                    window.companyDistributionChart.destroy();
                } catch (e) {
                    console.log('Error destroying company chart during deletion:', e);
                }
                window.companyDistributionChart = null;
            }
            
            if (window.industryInsightsChart) {
                try {
                    window.industryInsightsChart.destroy();
                } catch (e) {
                    console.log('Error destroying industry chart during deletion:', e);
                }
                window.industryInsightsChart = null;
            }
            
            // Now update the UI
            filterAndSortContacts();
            updateDashboardMetrics();
            
            // Update network visualization and all charts
            updateNetworkVisualization();
            
            // Explicitly recreate charts after DOM updates
            setTimeout(() => {
                try {
                    updateCompanyDistributionChart();
                    updateIndustryInsightsChart();
                } catch (chartError) {
                    console.error('Error updating charts after deletion:', chartError);
                }
            }, 100);
            
        } catch (error) {
            console.error('Error deleting contact:', error);
            showToast('Failed to delete contact', 'error');
            deleteContactModal.classList.add('hidden');
        }
    });

    document.getElementById('cancelDeleteContact').addEventListener('click', () => {
        deleteContactModal.classList.add('hidden');
    });

    // Download All Button Event Listener
    if (exportCsvBtn) {
        exportCsvBtn.addEventListener('click', () => {
            if (!contactsData.length) {
                showToast('No contacts to export', 'warning');
                return;
            }
            exportContactsCsv(contactsData);
            showToast('CSV exported', 'success');
        });
    }

    document.getElementById('downloadAllBtn').addEventListener('click', async () => {
        if (!userId) {
            showToast('Please sign in to download contacts', 'error');
            return;
        }

        try {
            // Create a zip file containing all vCards
            const zip = new JSZip();
            
            // Add each contact's vCard to the zip
            for (const contact of contactsData) {
                const response = await fetch(`${API_URL}/vcard/${contact.cardId}?userId=${encodeURIComponent(userId)}`, {
                headers: authHeaders(),
            });
                if (!response.ok) throw new Error(`Failed to download vCard for ${contact.name}`);
                
                const vcardContent = await response.text();
                const filename = `${contact.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}.vcf`;
                zip.file(filename, vcardContent);
            }
            
            // Generate and download the zip file
            const content = await zip.generateAsync({type: 'blob'});
            const url = window.URL.createObjectURL(content);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'contacts.zip';
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            document.body.removeChild(a);
            
            showToast('Successfully downloaded all contacts', 'success');
        } catch (error) {
            console.error('Error downloading contacts:', error);
            showToast('Failed to download contacts', 'error');
        }
    });

    // Make necessary variables and functions available globally
    window.userId = userId;
    window.contactsData = contactsData;
    window.API_URL = API_URL;
    window.filterAndSortContacts = filterAndSortContacts;
    window.showToast = showToast;
    window.deleteContact = deleteContact;
    window.showEditContactModal = showEditContactModal;
    window.openContactDetail = openContactDetail;

    // Update sign-in form submission
    signInModeToggle?.addEventListener('click', () => {
        setSignInMode(!signInIsRegister);
    });

    signInForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const username = document.getElementById('username').value.trim();
        const password = document.getElementById('password').value;
        const submitBtn = signInForm.querySelector('button[type="submit"]');

        if (!username || !password) {
            signInError.textContent = 'Please enter both username and password';
            signInError.classList.remove('hidden');
            return;
        }

        try {
            if (submitBtn) submitBtn.disabled = true;
            showAuthLoading(
                signInIsRegister ? 'Creating your account…' : 'Signing you in…',
                'Hang tight — this can take a few seconds.'
            );
            const path = signInIsRegister ? '/auth/register' : '/auth/login';
            const response = await fetch(`${API_URL}${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ username, password }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(data.error || 'Failed to sign in');
            }
            finishAuthenticatedSession(
                data.user,
                data.token,
                signInIsRegister ? 'Account created' : 'Signed in'
            );
        } catch (error) {
            console.error('Authentication error:', error);
            hideAuthLoading(true);
            signInError.textContent = error.message || 'Failed to sign in. Please check your credentials.';
            signInError.classList.remove('hidden');
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    });

    document.getElementById('headerSignInBtn')?.addEventListener('click', () => {
        showSignInModal();
    });

    document.getElementById('accountMenuBtn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleAccountMenu();
    });

    document.getElementById('accountMenuPanel')?.addEventListener('click', (e) => {
        // Close after choosing an action, but keep install/my card handlers intact.
        if (e.target.closest('.account-menu__item')) {
            window.setTimeout(closeAccountMenu, 0);
        }
    });

    document.addEventListener('click', (e) => {
        if (!e.target.closest('#accountMenu')) closeAccountMenu();
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAccountMenu();
    });

    signOutBtn?.addEventListener('click', async () => {
        showAuthLoading('Signing you out…', 'Clearing this device session.');
        try {
            await fetch(`${API_URL}/auth/logout`, {
                method: 'POST',
                headers: authHeaders(),
                credentials: 'include',
            });
        } catch (err) { /* ignore */ }
        clearAuthSession();
        hideAuthLoading();
        showSignInModal();
        switchToTab('scan');
    });

    // Process files in batches with concurrency control
    async function processBatch(files, startIndex, batchSize, concurrencyLimit, progressCallback) {
        const batch = Array.from(files).slice(startIndex, startIndex + batchSize);
        const results = [];
        const inProgress = new Set();

        async function processFile(file, index) {
            try {
                // Update status to "Processing..."
                updateThumbnailStatus(startIndex + index, null, "Processing...");
                
                // Process the file
                console.log(`Starting to process file ${startIndex + index}`);
                const result = await processBusinessCardFile(file);
                results[index] = { success: true, result };

                const newContacts = result?.contacts || (Array.isArray(result) ? result : []);
                warnIfDuplicates(newContacts);
                
                // Update UI immediately after API response
                console.log(`API success for file ${startIndex + index}`);
                updateThumbnailStatus(startIndex + index, true);
                
                // Call progress callback for individual file completion
                if (progressCallback) progressCallback(true);
            } catch (error) {
                console.error(`Error processing file ${startIndex + index}:`, error);
                results[index] = { success: false, error };
                
                // Update UI immediately on failure
                updateThumbnailStatus(startIndex + index, false);
                
                // Call progress callback for individual file completion (failure)
                if (progressCallback) progressCallback(false);
            } finally {
                inProgress.delete(index);
            }
        }

        const processNext = async () => {
            for (let i = 0; i < batch.length; i++) {
                if (!inProgress.has(i) && !results[i]) {
                    inProgress.add(i);
                    processFile(batch[i], i);

                    // Wait if we've hit the concurrency limit
                    if (inProgress.size >= concurrencyLimit) {
                        await new Promise(resolve => setTimeout(resolve, 100));
                    }
                }
            }
        };

        // Start initial batch of concurrent operations
        await processNext();

        // Wait for all operations to complete
        while (inProgress.size > 0) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        return results;
    }

    // Create upload confirmation modal
    const uploadConfirmModal = document.createElement('div');
    uploadConfirmModal.id = 'uploadConfirmModal';
    uploadConfirmModal.className = 'fixed inset-0 bg-gray-600 bg-opacity-50 overflow-y-auto h-full w-full hidden z-50';
    uploadConfirmModal.innerHTML = `
        <div class="relative top-20 mx-auto p-5 border w-96 shadow-lg rounded-md bg-white">
            <div class="mt-3 text-center">
                <div class="mx-auto flex items-center justify-center h-12 w-12 rounded-full bg-yellow-100">
                    <svg class="h-6 w-6 text-yellow-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/>
                </div>
                <h3 class="text-lg leading-6 font-medium text-gray-900 mt-4">Large Upload Warning</h3>
                <div class="mt-2 px-7 py-3">
                    <p class="text-sm text-gray-500" id="uploadConfirmMessage"></p>
                </div>
                <div class="items-center px-4 py-3">
                    <button id="confirmUpload" class="px-4 py-2 bg-yellow-600 text-white text-base font-medium rounded-md w-full shadow-sm hover:bg-yellow-700 focus:outline-none focus:ring-2 focus:ring-yellow-500">
                        Continue Upload
                    </button>
                    <button id="cancelUpload" class="mt-3 px-4 py-2 bg-gray-100 text-gray-700 text-base font-medium rounded-md w-full shadow-sm hover:bg-gray-200 focus:outline-none focus:ring-2 focus:ring-gray-500">
                        Cancel
                    </button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(uploadConfirmModal);

    let pendingFrontUpload = null;

    function askCardSidesChoice({ title, message, primary, secondary }) {
        const modal = document.getElementById('cardSidesModal');
        if (!modal) return Promise.resolve(false);
        document.getElementById('cardSidesTitle').textContent = title;
        document.getElementById('cardSidesMessage').textContent = message;
        document.getElementById('cardSidesPrimaryLabel').textContent = primary;
        document.getElementById('cardSidesSecondaryBtn').textContent = secondary;
        modal.classList.remove('hidden');
        document.body.style.overflow = 'hidden';
        return new Promise((resolve) => {
            const primaryBtn = document.getElementById('cardSidesPrimaryBtn');
            const secondaryBtn = document.getElementById('cardSidesSecondaryBtn');
            const closeBtn = document.getElementById('closeCardSidesModal');
            const finish = (value) => {
                modal.classList.add('hidden');
                document.body.style.overflow = '';
                primaryBtn.removeEventListener('click', onPrimary);
                secondaryBtn.removeEventListener('click', onSecondary);
                closeBtn.removeEventListener('click', onSecondary);
                modal.removeEventListener('click', onBackdrop);
                resolve(value);
            };
            const onPrimary = () => finish(true);
            const onSecondary = () => finish(false);
            const onBackdrop = (event) => {
                if (event.target === modal) finish(false);
            };
            primaryBtn.addEventListener('click', onPrimary);
            secondaryBtn.addEventListener('click', onSecondary);
            closeBtn.addEventListener('click', onSecondary);
            modal.addEventListener('click', onBackdrop);
        });
    }

    async function ingestPairedSides(frontFile, backFile, options = {}) {
        let front = frontFile;
        let back = backFile;
        if (!options.alreadyCropped) {
            if (front) {
                front = await cropAndConfirm(front, 'front');
                if (!front) return;
            }
            if (back) {
                back = await cropAndConfirm(back, 'back');
                if (!back) return;
            }
        }
        const sides = [front, back].filter(Boolean);
        if (!sides.length) return;
        if (processingStatus) processingStatus.textContent = sides.length > 1 ? 'Reading both sides…' : 'Reading card text…';
        setScanProcessing(true, 'Reading your card', sides.length > 1 ? 'Front and back together' : 'This usually takes a few seconds');
        resetBtn.classList.add('hidden');
        uploadProgress.textContent = '';
        thumbnailGallery.innerHTML = '';
        setUploadShimmer(true);
        sides.forEach((file, index) => {
            createThumbnailElement(file, index, null, sides.length > 1 ? (index === 0 ? 'Front' : 'Back') : '');
        });
        try {
            const result = await processBusinessCardSides(sides);
            const ok = !!(result?.contacts?.length);
            sides.forEach((_, index) => updateThumbnailStatus(index, ok));
            if (ok) {
                scanCompleteMessage.classList.remove('hidden');
                scanCompleteMessage.classList.add('success-banner');
                celebrateScanSuccess();
                const saved = normalizeSavedCard(result.contacts[0]);
                await loadContacts();
                refreshAllVisualizations();
                const fresh = contactsData.find((c) => c.cardId === saved.cardId) || saved;
                openScanReview({
                    ...fresh,
                    originalImageUrl: saved.originalImageUrl || fresh.originalImageUrl,
                    originalBackImageUrl: saved.originalBackImageUrl || fresh.originalBackImageUrl,
                    frontImage: saved.frontImage || fresh.frontImage,
                    backImage: saved.backImage || fresh.backImage,
                    cachedImageUrl: saved.originalImageUrl || fresh.cachedImageUrl,
                });
            } else {
                showToast('Could not save this card', 'error');
            }
        } catch (error) {
            console.error('Error processing card sides:', error);
            sides.forEach((_, index) => updateThumbnailStatus(index, false));
            showToast(error.message || 'Failed to process this card', 'error');
        } finally {
            setScanProcessing(false);
            setUploadShimmer(false);
            if (processingStatus) processingStatus.textContent = '';
            uploadProgress.textContent = '';
            if (fileUpload) fileUpload.value = '';
            const backInput = document.getElementById('fileUploadBack');
            if (backInput) backInput.value = '';
        }
    }

    // Shared ingest path for library uploads, drag-drop, and live camera captures
    async function ingestImageFiles(fileList, options = {}) {
        if (!await isAuthenticated()) {
            showToast('Please sign in to upload files', 'error');
            return;
        }

        const files = Array.from(fileList || []).filter((file) => file && String(file.type || '').startsWith('image/'));
        if (!files.length) {
            showToast('Please select at least one image file');
            return;
        }

        if (options.pairSides) {
            await ingestPairedSides(files[0], files[1], { alreadyCropped: options.alreadyCropped });
            return;
        }

        if (pendingFrontUpload && files.length === 1 && !options.skipPairPrompt) {
            const front = pendingFrontUpload;
            pendingFrontUpload = null;
            await ingestPairedSides(front, files[0]);
            return;
        }

        if (!options.skipPairPrompt && files.length === 1) {
            const addBack = await askCardSidesChoice({
                title: 'Add the other side?',
                message: 'If a number, email, or address is on the back, add that photo too. We will save both sides as one contact.',
                primary: 'Add the other side',
                secondary: 'This side only',
            });
            if (addBack) {
                pendingFrontUpload = files[0];
                showToast('Choose the back of the card');
                document.getElementById('fileUploadBack')?.click();
                return;
            }
        } else if (!options.skipPairPrompt && files.length === 2) {
            const pair = await askCardSidesChoice({
                title: 'Same card?',
                message: 'Save these as the front and back of one contact, or as two separate contacts.',
                primary: 'Front and back of one card',
                secondary: 'Two different cards',
            });
            if (pair) {
                await ingestPairedSides(files[0], files[1]);
                return;
            }
        }

        if (files.length === 1) {
            await ingestPairedSides(files[0], null, { alreadyCropped: options.alreadyCropped });
            return;
        }

        // Maximum number of files allowed to upload at once
        const MAX_FILES_ALLOWED = 10;
        
        // Enforce maximum file limit
        if (files.length > MAX_FILES_ALLOWED) {
            showToast(`You can only upload up to ${MAX_FILES_ALLOWED} files at once. Please reduce the number of files.`, 'error');
            // Reset the file input to clear the selection
            fileUpload.value = '';
            return;
        }

        // Show warning for large uploads
        if (files.length > 30) {
            // Update modal message
            const uploadConfirmMessage = document.getElementById('uploadConfirmMessage');
            uploadConfirmMessage.textContent = `You are about to upload ${files.length} files. This may take some time. Would you like to continue?`;
            
            // Show the modal
            const uploadConfirmModal = document.getElementById('uploadConfirmModal');
            uploadConfirmModal.classList.remove('hidden');

            // Return a promise that resolves when the user makes a choice
            const userChoice = await new Promise((resolve) => {
                const confirmUpload = document.getElementById('confirmUpload');
                const cancelUpload = document.getElementById('cancelUpload');

                const handleConfirm = () => {
                    cleanup();
                    resolve(true);
                };

                const handleCancel = () => {
                    cleanup();
                    resolve(false);
                };

                const cleanup = () => {
                    confirmUpload.removeEventListener('click', handleConfirm);
                    cancelUpload.removeEventListener('click', handleCancel);
                    uploadConfirmModal.classList.add('hidden');
                };

                confirmUpload.addEventListener('click', handleConfirm);
                cancelUpload.addEventListener('click', handleCancel);
            });

            if (!userChoice) {
                // User cancelled the upload
                fileUpload.value = '';
                return;
            }
        }

        // Initialize UI
        if (processingStatus) processingStatus.textContent = 'Preparing to process images...';
        setScanProcessing(true, 'Reading your cards', `Preparing ${files.length} images`);
        resetBtn.classList.add('hidden');
        uploadProgress.textContent = '';
        thumbnailGallery.innerHTML = ''; // Clear existing thumbnails
        setUploadShimmer(true);

        // Create progress tracking elements
        const progressContainer = document.createElement('div');
        progressContainer.className = 'panel';
        progressContainer.style.marginTop = '16px';
        progressContainer.innerHTML = `
            <div style="display:flex;justify-content:space-between;margin-bottom:8px;font-size:0.9rem;font-weight:600;">
                <span>Progress</span>
                <span id="progressText" style="color:var(--muted);font-weight:500;">0/${files.length}</span>
            </div>
            <div style="width:100%;background:var(--bg-deep);border-radius:999px;height:8px;overflow:hidden;">
                <div id="progressBar" style="width:0%;height:100%;background:var(--copper);border-radius:999px;transition:width 0.25s ease;"></div>
            </div>
            <div style="margin-top:10px;display:flex;justify-content:space-between;font-size:0.85rem;">
                <span id="successCount" style="color:var(--success);">Successful: 0</span>
                <span id="failureCount" style="color:var(--danger);">Failed: 0</span>
            </div>
        `;
        uploadProgress.parentNode.insertBefore(progressContainer, uploadProgress.nextSibling);

        const progressBar = document.getElementById('progressBar');
        const progressText = document.getElementById('progressText');
        const successCount = document.getElementById('successCount');
        const failureCount = document.getElementById('failureCount');

        try {
            // Configuration
            const BATCH_SIZE = 10; // Process 10 files at a time
            const CONCURRENCY_LIMIT = 5; // Process 3 files concurrently
            let totalProcessed = 0;
            let totalSuccess = 0;
            let totalFailed = 0;

            // Create a callback function to update progress for each individual file
            const updateFileProgress = (isSuccess) => {
                totalProcessed++;
                if (isSuccess) {
                    totalSuccess++;
                } else {
                    totalFailed++;
                }

                // Update UI for each file completion
                const progress = (totalProcessed / files.length) * 100;
                progressBar.style.width = `${progress}%`;
                progressText.textContent = `${totalProcessed}/${files.length}`;
                successCount.textContent = `Successful: ${totalSuccess}`;
                failureCount.textContent = `Failed: ${totalFailed}`;
            };

            // Create thumbnails for all files before processing starts
            Array.from(files).forEach((file, index) => {
                createThumbnailElement(file, index, null); // null means "pending"
            });

            // Process all files in batches
            for (let startIndex = 0; startIndex < files.length; startIndex += BATCH_SIZE) {
                const batchResults = await processBatch(
                    files, 
                    startIndex, 
                    BATCH_SIZE, 
                    CONCURRENCY_LIMIT,
                    updateFileProgress
                );
                
                // Allow UI to update
                await new Promise(resolve => setTimeout(resolve, 10));
            }

            // Final status update
            if (processingStatus) {
                processingStatus.textContent = `Completed: ${totalSuccess} successful, ${totalFailed} failed`;
                processingStatus.className = totalFailed === 0 ? 'text-green-600 font-medium' : 'text-yellow-600 font-medium';
            }

            // Show completion message
            showToast(`Processing complete: ${totalSuccess} successful, ${totalFailed} failed`, 
                     totalFailed === 0 ? 'success' : 'warning');
            
            if (totalSuccess > 0) {
                scanCompleteMessage.classList.remove('hidden');
                scanCompleteMessage.classList.add('success-banner');
                celebrateScanSuccess();
                
                // Reload contacts and refresh visualizations after successful upload
                await loadContacts();
                refreshAllVisualizations();
            }

        } catch (error) {
            console.error('Error processing files:', error);
            showToast('Failed to process files. Please try again.', 'error');
            // Reset UI state
            resetBtn.classList.add('hidden');
            if (processingStatus) processingStatus.textContent = '';
            uploadProgress.textContent = '';
        } finally {
            setScanProcessing(false);
            setUploadShimmer(false);
            // Reset the file input to allow selecting the same files again if needed
            fileUpload.value = '';
        }
    }

    fileUpload.addEventListener('change', async (event) => {
        await ingestImageFiles(event.target.files);
    });
    document.getElementById('fileUploadBack')?.addEventListener('change', async (event) => {
        const backFile = event.target.files?.[0];
        if (!backFile) return;
        if (pendingFrontUpload) {
            const front = pendingFrontUpload;
            pendingFrontUpload = null;
            await ingestPairedSides(front, backFile);
            return;
        }
        await ingestImageFiles([backFile]);
    });

    // Helper function to create thumbnail elements
    function createThumbnailElement(file, index, status, label = '') {
        const thumbnailContainer = document.createElement('div');
        thumbnailContainer.className = 'relative inline-block m-2';
        thumbnailContainer.id = `thumbnail-container-${index}`;
        
        const thumbnail = document.createElement('img');
        thumbnail.src = URL.createObjectURL(file);
        thumbnail.className = 'thumbnail w-32 h-32 object-cover rounded';
        thumbnail.id = `thumbnail-${index}`;
        
        const statusOverlay = document.createElement('div');
        let statusClass, statusText;
        
        if (status === true) {
            statusClass = 'bg-green-500';
            statusText = 'Processed';
        } else if (status === false) {
            statusClass = 'bg-red-500';
            statusText = 'Failed';
        } else {
            statusClass = 'bg-black bg-opacity-50';
            statusText = 'Pending...';
        }
        
        statusOverlay.className = `absolute bottom-0 left-0 right-0 ${statusClass} text-white text-xs p-1 text-center`;
        statusOverlay.textContent = statusText;
        statusOverlay.id = `status-${index}`;
        
        // Only add checkmark if status is known
        if (status !== null) {
            const checkmark = document.createElement('div');
            checkmark.className = `absolute top-2 right-2 ${
                status ? 'bg-green-500' : 'bg-red-500'
            } text-white rounded-full w-6 h-6 flex items-center justify-center shadow-md`;
            checkmark.innerHTML = status ? '✓' : '✕';
            checkmark.id = `checkmark-${index}`;
            thumbnailContainer.appendChild(checkmark);
        }
        
        thumbnailContainer.appendChild(thumbnail);
        if (label) {
            const sideLabel = document.createElement('span');
            sideLabel.className = 'thumbnail-side-label';
            sideLabel.textContent = label;
            thumbnailContainer.appendChild(sideLabel);
        }
        thumbnailContainer.appendChild(statusOverlay);
        thumbnailGallery.appendChild(thumbnailContainer);

        // Clean up object URL when thumbnail is loaded
        thumbnail.onload = () => URL.revokeObjectURL(thumbnail.src);
    }

    // Helper function to update thumbnail status
    function updateThumbnailStatus(index, success, customStatus = null) {
        console.log(`updateThumbnailStatus called for index ${index}, success: ${success}, message: ${customStatus || (success ? 'Processed' : 'Failed')}`);
        
        // Get DOM elements
        const statusElement = document.getElementById(`status-${index}`);
        const container = document.getElementById(`thumbnail-container-${index}`);
        
        if (!statusElement) {
            console.error(`Status element not found for index ${index}`);
            return;
        }
        
        // Determine the status text and class
        let statusText, statusClass;
        
        if (customStatus !== null) {
            // Use custom status message (for "Processing..." etc.)
            statusText = customStatus;
            statusClass = 'bg-black bg-opacity-50';
        } else if (success === true) {
            // Success state
            statusText = 'Processed';
            statusClass = 'bg-green-500';
        } else if (success === false) {
            // Error state
            statusText = 'Failed';
            statusClass = 'bg-red-500';
        } else {
            // Pending state (success is null)
            statusText = 'Pending...';
            statusClass = 'bg-black bg-opacity-50';
        }
        
        // Update status text and class
        statusElement.textContent = statusText;
        statusElement.className = `absolute bottom-0 left-0 right-0 ${statusClass} text-white text-xs p-1 text-center`;
        
        // Only add/update checkmark for success or failure (not for pending/processing)
        if (success === true || success === false) {
            // Add or update checkmark
            let checkmark = document.getElementById(`checkmark-${index}`);
            
            if (!checkmark && container) {
                checkmark = document.createElement('div');
                checkmark.className = `absolute top-2 right-2 ${
                    success ? 'bg-green-500' : 'bg-red-500'
                } text-white rounded-full w-6 h-6 flex items-center justify-center shadow-md`;
                checkmark.innerHTML = success ? '✓' : '✕';
                checkmark.id = `checkmark-${index}`;
                container.appendChild(checkmark);
            } else if (checkmark) {
                checkmark.className = `absolute top-2 right-2 ${
                    success ? 'bg-green-500' : 'bg-red-500'
                } text-white rounded-full w-6 h-6 flex items-center justify-center shadow-md`;
                checkmark.innerHTML = success ? '✓' : '✕';
            }
            
            // Add a brief animation for completed items
            if (checkmark) {
                checkmark.classList.add('animate-bounce');
                setTimeout(() => {
                    if (checkmark && checkmark.classList.contains('animate-bounce')) {
                        checkmark.classList.remove('animate-bounce');
                    }
                }, 1000);
            }
        }
    }

    // Folio full in-panel camera
    const dropZone = document.getElementById('dropZone');
    const cameraFlash = document.getElementById('cameraFlash');
    const cameraPanel = document.getElementById('cameraPanel');
    const cameraVideo = document.getElementById('cameraVideo');
    const cameraCanvas = document.getElementById('cameraCanvas');
    const cameraIdle = document.getElementById('cameraIdle');
    const cameraLiveUi = document.getElementById('cameraLiveUi');
    const cameraShutterBtn = document.getElementById('cameraShutterBtn');
    const cameraCloseBtn = document.getElementById('cameraCloseBtn');
    const cameraLibraryBtn = document.getElementById('cameraLibraryBtn');
    const scanMascotLive = document.getElementById('scanMascotLive');
    const cameraFlipBar = document.getElementById('cameraFlipBar');
    const cameraSkipBackBtn = document.getElementById('cameraSkipBackBtn');
    const cameraCardGuide = document.getElementById('cameraCardGuide');
    const cameraAlignHint = document.getElementById('cameraAlignHint');
    let cameraOpenBusy = false;
    let cameraStream = null;
    let cameraCapturing = false;
    let pendingFrontFile = null;
    let awaitingBackSide = false;
    let alignTimer = null;
    let alignHits = 0;
    const alignProbe = document.createElement('canvas');

    function setCameraSideChip(label) {
        const chip = document.getElementById('cameraSideChip');
        if (chip) chip.textContent = label;
        cameraShutterBtn?.setAttribute('aria-label', `Capture ${String(label || 'card').toLowerCase()} of card`);
    }

    function hideFlipBar() {
        cameraFlipBar?.classList.add('hidden');
        cameraPanel?.classList.remove('is-awaiting-back');
        const thumb = document.getElementById('cameraFlipThumb');
        if (thumb?.src?.startsWith('blob:')) {
            URL.revokeObjectURL(thumb.src);
            thumb.removeAttribute('src');
        }
        setCameraSideChip('Front');
    }

    function showFlipBar(file) {
        const thumb = document.getElementById('cameraFlipThumb');
        if (thumb) thumb.src = URL.createObjectURL(file);
        cameraFlipBar?.classList.remove('hidden');
        cameraPanel?.classList.add('is-awaiting-back');
        setCameraSideChip('Back');
    }

    function getCameraSourceEl(preferred) {
        if (preferred?.classList?.contains('camera-panel__shutter')) {
            return preferred;
        }
        return preferred || cameraShutterBtn || cameraPanel;
    }

    function playCameraFlash(sourceEl) {
        if (!cameraFlash || !sourceEl) return () => {};

        const rect = sourceEl.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;

        cameraFlash.style.setProperty('--flash-x', `${x}px`);
        cameraFlash.style.setProperty('--flash-y', `${y}px`);

        cameraFlash.classList.remove('is-on');
        void cameraFlash.offsetWidth;
        cameraFlash.classList.add('is-on');

        const pressTarget = sourceEl.closest('.camera-panel__shutter') || sourceEl;
        pressTarget.classList.add('is-pressing');
        document.body.classList.add('camera-flashing');

        return () => {
            cameraFlash.classList.remove('is-on');
            pressTarget.classList.remove('is-pressing');
            document.body.classList.remove('camera-flashing');
            cameraShutterBtn?.classList.remove('is-pressing');
        };
    }

    function setMascotSrc(src) {
        const mascot = document.getElementById('scanMascot');
        if (mascot) mascot.src = src;
        if (scanMascotLive) scanMascotLive.src = src;
    }

    function setGuideAligned(aligned) {
        cameraCardGuide?.classList.toggle('is-aligned', aligned);
        cameraPanel?.classList.toggle('is-aligned', aligned);
        if (cameraAlignHint) {
            cameraAlignHint.textContent = aligned
                ? 'Perfect — tap capture'
                : 'Fit the card inside the rectangle';
        }
    }

    function stopGuideAlignLoop() {
        if (alignTimer) {
            window.clearTimeout(alignTimer);
            alignTimer = null;
        }
        alignHits = 0;
        setGuideAligned(false);
    }

    function scoreCardInGuide(videoEl, guideEl) {
        if (!videoEl?.videoWidth || !guideEl) return 0;
        const box = mapOverlayToSourceBox(videoEl, guideEl, videoEl.videoWidth, videoEl.videoHeight);
        if (!box || box.width < 24 || box.height < 16) return 0;
        const pad = Math.min(box.width, box.height) * 0.16;
        const region = {
            x: Math.max(0, box.x - pad),
            y: Math.max(0, box.y - pad),
            width: box.width + pad * 2,
            height: box.height + pad * 2,
        };
        region.width = Math.min(videoEl.videoWidth - region.x, region.width);
        region.height = Math.min(videoEl.videoHeight - region.y, region.height);
        const pw = 220;
        const ph = Math.max(24, Math.round(pw * (region.height / Math.max(1, region.width))));
        alignProbe.width = pw;
        alignProbe.height = ph;
        const ctx = alignProbe.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(videoEl, region.x, region.y, region.width, region.height, 0, 0, pw, ph);

        if (window.FolioCrop?.detectQuad) {
            const found = FolioCrop.detectQuad(alignProbe);
            if (!found || found.method === 'fallback' || found.score < 0.3) return 0;
            const xs = found.quad.map((p) => p[0]);
            const ys = found.quad.map((p) => p[1]);
            const minX = Math.min(...xs);
            const maxX = Math.max(...xs);
            const minY = Math.min(...ys);
            const maxY = Math.max(...ys);
            const bw = Math.max(1, maxX - minX);
            const bh = Math.max(1, maxY - minY);
            const gx = ((box.x - region.x) / region.width) * pw;
            const gy = ((box.y - region.y) / region.height) * ph;
            const gw = (box.width / region.width) * pw;
            const gh = (box.height / region.height) * ph;
            const overlapW = Math.max(0, Math.min(maxX, gx + gw) - Math.max(minX, gx));
            const overlapH = Math.max(0, Math.min(maxY, gy + gh) - Math.max(minY, gy));
            const overlap = overlapW * overlapH;
            const guideCover = overlap / Math.max(1, gw * gh);
            const cardInside = overlap / (bw * bh);
            const aspect = bw / bh;
            if (guideCover < 0.72 || cardInside < 0.78) return 0;
            if (aspect < 1.28 || aspect > 2.15) return 0;
            const ordered = FolioCrop.orderCorners(found.quad);
            const skewY = Math.abs(ordered[0][1] - ordered[1][1]) / ph;
            const skewX = Math.abs(ordered[0][0] - ordered[3][0]) / pw;
            if (skewY > 0.1 || skewX > 0.1) return 0;
            return found.score;
        }

        let data;
        try {
            data = ctx.getImageData(0, 0, pw, ph).data;
        } catch (err) {
            return 0;
        }
        const luma = new Uint8Array(pw * ph);
        let sum = 0;
        for (let i = 0; i < luma.length; i += 1) {
            const j = i * 4;
            const v = (data[j] * 299 + data[j + 1] * 587 + data[j + 2] * 114) / 1000;
            luma[i] = v;
            sum += v;
        }
        const mean = sum / luma.length;
        let varSum = 0;
        for (let i = 0; i < luma.length; i += 1) {
            const d = luma[i] - mean;
            varSum += d * d;
        }
        const std = Math.sqrt(varSum / luma.length);
        if (mean < 88 || mean > 236 || std < 14 || std > 58) return 0;
        return Math.min(1, std / 32);
    }

    function tickGuideAlign() {
        if (!cameraStream || cameraCapturing) {
            alignTimer = window.setTimeout(tickGuideAlign, 180);
            return;
        }
        const score = scoreCardInGuide(cameraVideo, cameraCardGuide);
        if (score >= 0.42) alignHits += 1;
        else alignHits = Math.max(0, alignHits - 1);
        setGuideAligned(alignHits >= 3);
        alignTimer = window.setTimeout(tickGuideAlign, 160);
    }

    function startGuideAlignLoop() {
        stopGuideAlignLoop();
        alignTimer = window.setTimeout(tickGuideAlign, 220);
    }

    function setCameraLiveUi(isLive) {
        cameraPanel?.classList.toggle('is-live', isLive);
        document.body.classList.toggle('camera-live', isLive);
        cameraIdle?.classList.toggle('hidden', isLive);
        cameraLiveUi?.classList.toggle('hidden', !isLive);
        setMascotSrc(isLive ? '/assets/mascot-scanning.svg' : '/assets/mascot-idle.svg');
        if (isLive) startGuideAlignLoop();
        else stopGuideAlignLoop();
    }

    function stopLiveCamera() {
        stopGuideAlignLoop();
        if (cameraStream) {
            cameraStream.getTracks().forEach((track) => track.stop());
            cameraStream = null;
        }
        if (cameraVideo) {
            cameraVideo.srcObject = null;
        }
        hideFlipBar();
        awaitingBackSide = false;
        setCameraLiveUi(false);
    }

    async function closeCameraAndMaybeSave() {
        const pending = pendingFrontFile;
        pendingFrontFile = null;
        awaitingBackSide = false;
        stopLiveCamera();
        if (pending) {
            await ingestImageFiles([pending], { skipPairPrompt: true, alreadyCropped: true });
        }
    }

    async function requestCameraStream() {
        const wide = isWideAppLayout();
        if (!wide) {
            try {
                return await navigator.mediaDevices.getUserMedia({
                    audio: false,
                    video: {
                        facingMode: { exact: 'environment' },
                        width: { ideal: 1920 },
                        height: { ideal: 1080 },
                    },
                });
            } catch (err) {
                console.warn('Rear camera unavailable, trying any back-facing device', err);
            }
            try {
                return await navigator.mediaDevices.getUserMedia({
                    audio: false,
                    video: { facingMode: { ideal: 'environment' } },
                });
            } catch (err) {
                console.warn('Ideal rear camera failed, trying any camera', err);
            }
        }
        try {
            return await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { width: { ideal: 1280 }, height: { ideal: 720 } },
            });
        } catch (err) {
            console.warn('Preferred camera failed, trying any video device', err);
            return navigator.mediaDevices.getUserMedia({ audio: false, video: true });
        }
    }

    function applyNaturalCameraPreview(video) {
        if (!video) return;
        video.style.setProperty('transform', 'none', 'important');
        video.style.setProperty('-webkit-transform', 'none', 'important');
    }

    async function waitForCameraFrame(video, timeoutMs = 4000) {
        if (!video) return false;
        if (video.readyState >= 2 && video.videoWidth > 0) return true;
        return new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                video.removeEventListener('loadeddata', onReady);
                video.removeEventListener('loadedmetadata', onReady);
                clearTimeout(timer);
                resolve(video.videoWidth > 0);
            };
            const onReady = () => {
                if (video.videoWidth > 0 || video.readyState >= 2) finish();
            };
            video.addEventListener('loadeddata', onReady);
            video.addEventListener('loadedmetadata', onReady);
            const timer = setTimeout(finish, timeoutMs);
        });
    }

    async function startLiveCamera(fromEl, options = {}) {
        const fallbackToLibrary = options.fallbackToLibrary !== false;
        if (cameraOpenBusy) return;
        if (!userId) {
            showToast('Please sign in to upload files', 'error');
            showSignInModal();
            return;
        }

        if (!navigator.mediaDevices?.getUserMedia) {
            if (fallbackToLibrary) openPhotoLibrary(fromEl);
            else showToast('Camera is not supported in this browser', 'error');
            return;
        }

        if (cameraStream) {
            cameraPanel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            return;
        }

        cameraOpenBusy = true;
        try {
            const wide = isWideAppLayout();
            cameraStream = await requestCameraStream();
            const facing = cameraStream.getVideoTracks()[0]?.getSettings?.()?.facingMode || '';
            cameraPanel?.classList.toggle('is-selfie', facing === 'user' || (wide && facing !== 'environment'));
            if (cameraVideo) {
                cameraVideo.setAttribute('playsinline', 'true');
                cameraVideo.setAttribute('webkit-playsinline', 'true');
                cameraVideo.muted = true;
                applyNaturalCameraPreview(cameraVideo);
                cameraVideo.srcObject = cameraStream;
                await waitForCameraFrame(cameraVideo);
                await cameraVideo.play().catch((err) => {
                    console.warn('video.play failed', err);
                });
            }
            setCameraLiveUi(true);
            setCameraSideChip('Front');
            cameraPanel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch (err) {
            console.warn('Live camera unavailable', err);
            if (fallbackToLibrary) {
                showToast('Camera unavailable — opening photo library', 'error');
                openPhotoLibrary(fromEl);
            } else {
                showToast('Could not open the camera. Tap the panel to try again.', 'error');
            }
        } finally {
            cameraOpenBusy = false;
        }
    }

    function openPhotoLibrary(fromEl) {
        if (!fileUpload) return;
        if (!userId) {
            showToast('Please sign in to upload files', 'error');
            showSignInModal();
            return;
        }
        fileUpload.click();
    }

    async function captureFromLiveCamera() {
        if (!cameraStream || !cameraVideo || !cameraCanvas || cameraCapturing) return;
        if (cameraVideo.readyState < 2 || !cameraVideo.videoWidth) {
            showToast('Camera is still starting…');
            return;
        }

        cameraCapturing = true;
        const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        let cleanup = () => {};
        if (!reduceMotion) {
            cleanup = playCameraFlash(cameraShutterBtn || cameraPanel);
        }

        try {
            const width = cameraVideo.videoWidth || 1280;
            const height = cameraVideo.videoHeight || 720;
            cameraCanvas.width = width;
            cameraCanvas.height = height;
            const ctx = cameraCanvas.getContext('2d');
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(cameraVideo, 0, 0, width, height);

            const guide = document.getElementById('cameraCardGuide');
            const framed = cropCanvasToGuide(cameraCanvas, cameraVideo, guide);
            const file = await new Promise((resolve, reject) => {
                framed.toBlob((blob) => {
                    if (!blob) {
                        reject(new Error('Capture failed'));
                        return;
                    }
                    const side = awaitingBackSide ? 'back' : 'front';
                    resolve(new File([blob], `folio-frame-${side}-${Date.now()}.jpg`, { type: 'image/jpeg' }));
                }, 'image/jpeg', 0.78);
            });

            if (awaitingBackSide && pendingFrontFile) {
                const front = pendingFrontFile;
                pendingFrontFile = null;
                awaitingBackSide = false;
                hideFlipBar();
                stopLiveCamera();
                setMascotSrc('/assets/mascot-scanning.svg');
                await ingestImageFiles([front, file], { pairSides: true, alreadyCropped: true });
                return;
            }

            pendingFrontFile = file;
            awaitingBackSide = true;
            showFlipBar(file);
            showToast('Now scan the back side, or skip if there is no back');
        } catch (err) {
            console.error(err);
            showToast('Could not capture photo', 'error');
        } finally {
            window.setTimeout(() => {
                cleanup();
            }, reduceMotion ? 0 : 420);
            cameraCapturing = false;
        }
    }

    cameraShutterBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        captureFromLiveCamera();
    });
    cameraCloseBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeCameraAndMaybeSave();
    });
    cameraSkipBackBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeCameraAndMaybeSave();
    });
    cameraFlipBar?.addEventListener('click', (e) => {
        if (!e.target.closest('#cameraSkipBackBtn, .camera-panel__flip-skip')) return;
        e.preventDefault();
        e.stopPropagation();
        closeCameraAndMaybeSave();
    }, true);
    cameraLibraryBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openPhotoLibrary(cameraLibraryBtn);
    });
    cameraPanel?.addEventListener('click', (e) => {
        if (cameraStream) return;
        if (e.target.closest('button')) return;
        startLiveCamera(cameraPanel);
    });

    function isWideAppLayout() {
        return window.matchMedia('(min-width: 1024px)').matches;
    }

    function updateScanIdleCopy() {
        const sub = document.getElementById('cameraIdleSub');
        if (!sub) return;
        sub.textContent = isWideAppLayout()
            ? 'Drop a card photo, or open the webcam rectangle'
            : 'Fit the visiting card inside the rectangle';
    }

    updateScanIdleCopy();
    window.matchMedia('(min-width: 1024px)').addEventListener('change', updateScanIdleCopy);

    document.getElementById('recentScansAll')?.addEventListener('click', () => {
        switchToTab('contacts');
    });

    document.getElementById('desktopWebcamBtn')?.addEventListener('click', (e) => {
        e.preventDefault();
        startLiveCamera(e.currentTarget);
    });
    document.getElementById('desktopUploadBtn')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openPhotoLibrary(e.currentTarget);
    });

    // Auto-open camera on phones/tablets only — laptops start from drop/upload.
    // Public referral links must stay on the slip, not jump into camera/sign-in.
    if (!isWideAppLayout() && !scanContent?.classList.contains('hidden') && !window.location.pathname.startsWith('/r/')) {
        window.setTimeout(() => startLiveCamera(cameraPanel, { fallbackToLibrary: false }), 350);
    }
    scanTab?.addEventListener('click', () => {
        if (isWideAppLayout()) return;
        window.setTimeout(() => startLiveCamera(cameraPanel, { fallbackToLibrary: false }), 200);
    });

    let networkResizeTimer = null;
    window.addEventListener('resize', () => {
        if (networkContent?.classList.contains('hidden')) return;
        window.clearTimeout(networkResizeTimer);
        networkResizeTimer = window.setTimeout(() => {
            updateNetworkAssistantCopy();
            fitNetworkAssistant();
        }, 250);
    });

    const stopCameraOnTabLeave = () => closeCameraAndMaybeSave();
    contactsTab?.addEventListener('click', stopCameraOnTabLeave);
    networkTab?.addEventListener('click', stopCameraOnTabLeave);
    document.getElementById('chatButton')?.addEventListener('click', stopCameraOnTabLeave);
    window.addEventListener('pagehide', () => {
        closeCameraAndMaybeSave();
    });

    if (cameraPanel && fileUpload) {
        ['dragenter', 'dragover'].forEach(evt => {
            cameraPanel.addEventListener(evt, (e) => {
                e.preventDefault();
                cameraPanel.classList.add('is-dragover');
            });
        });
        ['dragleave', 'drop'].forEach(evt => {
            cameraPanel.addEventListener(evt, (e) => {
                e.preventDefault();
                cameraPanel.classList.remove('is-dragover');
            });
        });
        cameraPanel.addEventListener('drop', (e) => {
            const files = e.dataTransfer?.files;
            if (!files?.length) return;
            const dt = new DataTransfer();
            Array.from(files).forEach(f => {
                if (f.type.startsWith('image/')) dt.items.add(f);
            });
            if (dt.files.length) {
                fileUpload.files = dt.files;
                fileUpload.dispatchEvent(new Event('change'));
            }
        });
    }

    if (dropZone && fileUpload) {
        ['dragenter', 'dragover'].forEach(evt => {
            dropZone.addEventListener(evt, (e) => {
                e.preventDefault();
                dropZone.classList.add('is-dragover');
            });
        });
        ['dragleave', 'drop'].forEach(evt => {
            dropZone.addEventListener(evt, (e) => {
                e.preventDefault();
                dropZone.classList.remove('is-dragover');
            });
        });
        dropZone.addEventListener('drop', (e) => {
            const files = e.dataTransfer?.files;
            if (!files?.length) return;
            const dt = new DataTransfer();
            Array.from(files).forEach(f => {
                if (f.type.startsWith('image/')) dt.items.add(f);
            });
            if (dt.files.length) {
                fileUpload.files = dt.files;
                fileUpload.dispatchEvent(new Event('change'));
            }
        });
    }

    // ——— My Card studio ———
    const MY_CARD_FIELD_IDS = [
        'myCardName', 'myCardTitle', 'myCardCompany', 'myCardBio', 'myCardEmail',
        'myCardPhone', 'myCardWebsite', 'myCardLinkedin', 'myCardTwitter',
        'myCardInstagram', 'myCardGithub', 'myCardAddress', 'myCardSlug'
    ];
    const LOCK_THEMES = {
        navy: { top: '#121a2e', bottom: '#1b2a4a', ink: '#faf7f1', accent: '#c4a574', qrDark: '#1b2a4a', qrLight: '#ffffff' },
        cream: { top: '#f7f3eb', bottom: '#e8e1d4', ink: '#1b2a4a', accent: '#b08d55', qrDark: '#1b2a4a', qrLight: '#ffffff' },
        midnight: { top: '#070b12', bottom: '#141c2c', ink: '#f4f0e8', accent: '#c4a574', qrDark: '#0e1420', qrLight: '#faf7f1' },
        copper: { top: '#8a6a3a', bottom: '#c4a574', ink: '#1b2a4a', accent: '#faf7f1', qrDark: '#1b2a4a', qrLight: '#faf7f1' },
    };
    let lockTemplate = 'navy';
    let publicCardData = null;
    let myCardSyncTimer = null;

    function slugifyCard(value) {
        return (value || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    }

    function cardInitials(name) {
        const parts = (name || '').trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return 'F';
        return ((parts[0][0] || '') + (parts[1] ? parts[1][0] : '')).toUpperCase();
    }

    function myCardPublicUrl(card) {
        const slug = slugifyCard(card?.slug || card?.name || userId || TEMP_USER_ID) || (userId || TEMP_USER_ID);
        return `${window.location.origin}/?card=${encodeURIComponent(slug)}`;
    }

    function qrPayloadForCard(card) {
        const mode = document.querySelector('input[name="myCardQrMode"]:checked')?.value || card.qrMode || 'url';
        if (mode === 'vcard') return buildVCard({ ...card, profileUrl: myCardPublicUrl(card) });
        return myCardPublicUrl(card);
    }

    function socialLink(label, href) {
        const url = normalizeHref(href);
        if (!url) return '';
        return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`;
    }

    function fillDigitalCard(el, card) {
        if (!el) return;
        const theme = card.theme || 'navy';
        const layout = card.layout || 'classic';
        el.dataset.theme = theme;
        el.dataset.layout = layout;
        el.style.setProperty('--dc-accent', card.accent || '#c4a574');
        const avatarSrc = (card.avatar || '').startsWith('data:image/') || /^(https?:)/i.test(card.avatar || '')
            ? card.avatar
            : '';
        const avatar = avatarSrc
            ? `<img class="dc-card__avatar" src="${avatarSrc}" alt="">`
            : `<div class="dc-card__avatar dc-card__avatar--fallback">${escapeHtml(cardInitials(card.name))}</div>`;
        const roleLine = [card.title, card.company].filter(Boolean).join(' · ');
        const contactBits = [
            card.email ? `<a href="mailto:${escapeHtml(card.email)}">${escapeHtml(card.email)}</a>` : '',
            card.phone ? `<a href="tel:${escapeHtml(card.phone)}">${escapeHtml(card.phone)}</a>` : '',
            card.website ? `<a href="${escapeHtml(normalizeHref(card.website))}" target="_blank" rel="noopener">${escapeHtml(card.website)}</a>` : '',
        ].filter(Boolean).join('');
        el.innerHTML = `
            <div class="dc-card__top">
                ${avatar}
                <div>
                    <h3 class="dc-card__name">${escapeHtml(card.name || 'Your name')}</h3>
                    <p class="dc-card__meta">${escapeHtml(roleLine || 'Title · Company')}</p>
                </div>
            </div>
            ${card.bio ? `<p class="dc-card__bio">${escapeHtml(card.bio)}</p>` : ''}
            <div class="dc-card__contacts">${contactBits}</div>
            <div class="dc-card__socials">
                ${socialLink('LinkedIn', card.linkedin)}
                ${socialLink('X', card.twitter)}
                ${socialLink('Instagram', card.instagram)}
                ${socialLink('GitHub', card.github)}
            </div>
        `;
    }

    function readMyCardForm() {
        const stored = loadMyCard();
        return {
            name: document.getElementById('myCardName')?.value?.trim() || '',
            title: document.getElementById('myCardTitle')?.value?.trim() || '',
            company: document.getElementById('myCardCompany')?.value?.trim() || '',
            bio: document.getElementById('myCardBio')?.value?.trim() || '',
            email: document.getElementById('myCardEmail')?.value?.trim() || '',
            phone: document.getElementById('myCardPhone')?.value?.trim() || '',
            website: document.getElementById('myCardWebsite')?.value?.trim() || '',
            linkedin: document.getElementById('myCardLinkedin')?.value?.trim() || '',
            twitter: document.getElementById('myCardTwitter')?.value?.trim() || '',
            instagram: document.getElementById('myCardInstagram')?.value?.trim() || '',
            github: document.getElementById('myCardGithub')?.value?.trim() || '',
            address: document.getElementById('myCardAddress')?.value?.trim() || '',
            slug: slugifyCard(document.getElementById('myCardSlug')?.value) || '',
            avatar: stored.avatar || '',
            theme: stored.theme || 'navy',
            layout: stored.layout || 'classic',
            accent: document.getElementById('myCardAccent')?.value || stored.accent || '#c4a574',
            qrMode: document.querySelector('input[name="myCardQrMode"]:checked')?.value || stored.qrMode || 'url',
        };
    }

    function fillMyCardForm(card) {
        const setVal = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.value = value || '';
        };
        setVal('myCardName', card.name);
        setVal('myCardTitle', card.title);
        setVal('myCardCompany', card.company);
        setVal('myCardBio', card.bio);
        setVal('myCardEmail', card.email);
        setVal('myCardPhone', card.phone);
        setVal('myCardWebsite', card.website);
        setVal('myCardLinkedin', card.linkedin);
        setVal('myCardTwitter', card.twitter);
        setVal('myCardInstagram', card.instagram);
        setVal('myCardGithub', card.github);
        setVal('myCardAddress', card.address);
        setVal('myCardSlug', card.slug);
        const accent = document.getElementById('myCardAccent');
        if (accent) accent.value = card.accent || '#c4a574';
        const avatarImg = document.getElementById('myCardAvatarImg');
        const avatarFallback = document.getElementById('myCardAvatarFallback');
        if (avatarImg && avatarFallback) {
            if (card.avatar) {
                avatarImg.src = card.avatar;
                avatarImg.classList.remove('hidden');
                avatarFallback.classList.add('hidden');
            } else {
                avatarImg.removeAttribute('src');
                avatarImg.classList.add('hidden');
                avatarFallback.classList.remove('hidden');
            }
        }
        document.querySelectorAll('#myCardThemeRow [data-theme]').forEach((btn) => {
            btn.classList.toggle('is-active', btn.dataset.theme === (card.theme || 'navy'));
        });
        document.querySelectorAll('#myCardLayoutRow [data-layout]').forEach((btn) => {
            btn.classList.toggle('is-active', btn.dataset.layout === (card.layout || 'classic'));
        });
        const qrMode = card.qrMode === 'vcard' ? 'vcard' : 'url';
        document.querySelectorAll('input[name="myCardQrMode"]').forEach((input) => {
            input.checked = input.value === qrMode;
        });
        lockTemplate = card.lockTemplate || card.theme || 'navy';
        document.querySelectorAll('#lockTemplateRow [data-lock-template]').forEach((btn) => {
            btn.classList.toggle('is-active', btn.dataset.lockTemplate === lockTemplate);
        });
    }

    function renderMyCardQr(card, canvasEl) {
        const canvas = canvasEl || document.getElementById('myCardQrCanvas');
        if (!canvas || typeof QRCode === 'undefined') return;
        const payload = qrPayloadForCard(card);
        if (!card.name && !card.email && !card.phone) {
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = '#5c6578';
            ctx.font = '12px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText('Add your details', canvas.width / 2, canvas.height / 2);
            return;
        }
        QRCode.toCanvas(canvas, payload, {
            width: canvas.width || 220,
            margin: 1,
            color: { dark: '#1b2a4a', light: '#ffffff' },
            errorCorrectionLevel: 'M',
        }, (err) => {
            if (err) console.warn('QR render failed', err);
        });
    }

    function refreshMyCardPreview() {
        const card = readMyCardForm();
        fillDigitalCard(document.getElementById('digitalCardPreview'), card);
        renderMyCardQr(card);
        const hint = document.getElementById('myCardSlugHint');
        const urlLabel = document.getElementById('myCardPublicUrl');
        const url = myCardPublicUrl(card);
        if (hint) hint.textContent = `Public link: ${url}`;
        if (urlLabel) urlLabel.textContent = url;
        renderLockPreview();
    }

    function hydrateMyCardStudio() {
        fillMyCardForm(loadMyCard());
        refreshMyCardPreview();
        syncMyCardFromApi();
    }

    async function syncMyCardFromApi() {
        if (!userId || !navigator.onLine) return;
        try {
            const res = await fetch(`${API_URL}/profile?userId=${encodeURIComponent(userId)}`, {
                headers: authHeaders(),
            });
            if (!res.ok) return;
            const data = await res.json();
            if (data?.profile?.name) {
                const local = loadMyCard();
                const merged = { ...local, ...data.profile };
                if (local.avatar && !data.profile.avatar) merged.avatar = local.avatar;
                saveMyCard(merged);
                fillMyCardForm(merged);
                refreshMyCardPreview();
            }
        } catch (err) {
            /* local card is enough until API is deployed */
        }
    }

    async function persistMyCard(card, { toast = true } = {}) {
        if (!card.name) {
            showToast('Add your name before saving', 'warning');
            return false;
        }
        if (!card.slug) card.slug = slugifyCard(card.name) || slugifyCard(userId);
        card.lockTemplate = lockTemplate;
        saveMyCard(card);
        refreshMyCardPreview();
        if (navigator.onLine && userId) {
            try {
                const res = await fetch(`${API_URL}/profile`, {
                    method: 'PUT',
                    headers: authHeaders(),
                    body: JSON.stringify({ ...card, userId }),
                });
                if (res.status === 409) {
                    showToast('That public link is already taken', 'warning');
                    return false;
                }
            } catch (err) {
                /* stay on localStorage */
            }
        }
        if (toast) showToast('My Card saved', 'success');
        return true;
    }

    async function downloadProfileVcf(card, slug) {
        const filename = `${(card.name || 'contact').replace(/[^\w.-]+/g, '_')}.vcf`;
        if (navigator.onLine) {
            try {
                if (slug) {
                    const res = await fetch(`${API_URL}/vcard/profile/${encodeURIComponent(slug)}`);
                    if (res.ok) {
                        downloadBlob(new Blob([await res.text()], { type: 'text/vcard' }), filename);
                        return;
                    }
                }
                const posted = await fetch(`${API_URL}/vcard`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...card, profileUrl: myCardPublicUrl(card), version: '3.0' }),
                });
                if (posted.ok) {
                    downloadBlob(new Blob([await posted.text()], { type: 'text/vcard' }), filename);
                    return;
                }
            } catch (err) {
                /* fall through to local generator */
            }
        }
        downloadBlob(new Blob([buildVCard({ ...card, profileUrl: myCardPublicUrl(card) })], { type: 'text/vcard' }), filename);
    }

    function compressAvatarFile(file) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            const url = URL.createObjectURL(file);
            img.onload = () => {
                const size = 512;
                const canvas = document.createElement('canvas');
                canvas.width = size;
                canvas.height = size;
                const ctx = canvas.getContext('2d');
                const scale = Math.max(size / img.width, size / img.height);
                const w = img.width * scale;
                const h = img.height * scale;
                ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
                URL.revokeObjectURL(url);
                resolve(canvas.toDataURL('image/jpeg', 0.82));
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('Could not read photo'));
            };
            img.src = url;
        });
    }

    function loadImage(src) {
        return new Promise((resolve) => {
            if (!src) {
                resolve(null);
                return;
            }
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => resolve(null);
            img.src = src;
        });
    }

    function qrToCanvas(payload, size, colors) {
        return new Promise((resolve, reject) => {
            if (typeof QRCode === 'undefined') {
                reject(new Error('QR library missing'));
                return;
            }
            const canvas = document.createElement('canvas');
            QRCode.toCanvas(canvas, payload, {
                width: size,
                margin: 1,
                color: { dark: colors.qrDark, light: colors.qrLight },
                errorCorrectionLevel: 'M',
            }, (err) => {
                if (err) reject(err);
                else resolve(canvas);
            });
        });
    }

    function roundRectPath(ctx, x, y, w, h, r) {
        const radius = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + radius, y);
        ctx.arcTo(x + w, y, x + w, y + h, radius);
        ctx.arcTo(x + w, y + h, x, y + h, radius);
        ctx.arcTo(x, y + h, x, y, radius);
        ctx.arcTo(x, y, x + w, y, radius);
        ctx.closePath();
    }

    async function drawLockWallpaper(canvas, card, templateKey) {
        const theme = LOCK_THEMES[templateKey] || LOCK_THEMES.navy;
        const w = canvas.width;
        const h = canvas.height;
        const ctx = canvas.getContext('2d');
        const grad = ctx.createLinearGradient(0, 0, 0, h);
        grad.addColorStop(0, theme.top);
        grad.addColorStop(1, theme.bottom);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);

        ctx.fillStyle = theme.accent;
        ctx.globalAlpha = 0.18;
        ctx.beginPath();
        ctx.arc(w * 0.82, h * 0.18, w * 0.38, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;

        const avatarSize = Math.round(w * 0.28);
        const avatarY = Math.round(h * 0.18);
        const avatarX = Math.round((w - avatarSize) / 2);
        const avatarImg = await loadImage(card.avatar);
        ctx.save();
        ctx.beginPath();
        ctx.arc(avatarX + avatarSize / 2, avatarY + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
        ctx.closePath();
        ctx.clip();
        if (avatarImg) {
            ctx.drawImage(avatarImg, avatarX, avatarY, avatarSize, avatarSize);
        } else {
            ctx.fillStyle = theme.accent;
            ctx.fillRect(avatarX, avatarY, avatarSize, avatarSize);
            ctx.fillStyle = theme.ink;
            ctx.font = `700 ${Math.round(avatarSize * 0.32)}px Georgia, serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(cardInitials(card.name), avatarX + avatarSize / 2, avatarY + avatarSize / 2 + 4);
        }
        ctx.restore();
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = Math.max(4, w * 0.008);
        ctx.beginPath();
        ctx.arc(avatarX + avatarSize / 2, avatarY + avatarSize / 2, avatarSize / 2 + ctx.lineWidth, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = theme.ink;
        ctx.textAlign = 'center';
        ctx.font = `700 ${Math.round(w * 0.072)}px Georgia, serif`;
        ctx.fillText(card.name || 'Your name', w / 2, avatarY + avatarSize + Math.round(h * 0.055));
        ctx.font = `500 ${Math.round(w * 0.032)}px "DM Sans", sans-serif`;
        ctx.globalAlpha = 0.78;
        const role = [card.title, card.company].filter(Boolean).join('  ·  ') || 'Add your title';
        ctx.fillText(role, w / 2, avatarY + avatarSize + Math.round(h * 0.09));
        ctx.globalAlpha = 1;

        const qrSize = Math.round(w * 0.42);
        const qrY = Math.round(h * 0.58);
        const qrX = Math.round((w - qrSize) / 2);
        try {
            const qrCanvas = await qrToCanvas(myCardPublicUrl(card), qrSize, theme);
            const pad = Math.round(qrSize * 0.08);
            ctx.fillStyle = theme.qrLight;
            roundRectPath(ctx, qrX - pad / 2, qrY - pad / 2, qrSize + pad, qrSize + pad, 28);
            ctx.fill();
            ctx.drawImage(qrCanvas, qrX, qrY, qrSize, qrSize);
        } catch (err) {
            console.warn('Lock screen QR failed', err);
        }

        ctx.fillStyle = theme.ink;
        ctx.globalAlpha = 0.8;
        ctx.font = `600 ${Math.round(w * 0.028)}px "DM Sans", sans-serif`;
        ctx.fillText('Scan to save contact', w / 2, qrY + qrSize + Math.round(h * 0.045));
        ctx.globalAlpha = 0.45;
        ctx.font = `600 ${Math.round(w * 0.022)}px Georgia, serif`;
        ctx.fillText('Folio', w / 2, h - Math.round(h * 0.045));
        ctx.globalAlpha = 1;
    }

    async function renderLockPreview() {
        const preview = document.getElementById('lockPreviewCanvas');
        if (!preview) return;
        const card = readMyCardForm();
        const size = (document.getElementById('lockSizeSelect')?.value || '1080x1920').split('x');
        const ratio = Number(size[1]) / Number(size[0]);
        preview.width = 270;
        preview.height = Math.round(270 * ratio);
        await drawLockWallpaper(preview, card, lockTemplate);
    }

    async function downloadLockWallpaper() {
        const card = readMyCardForm();
        if (!card.name) {
            showToast('Add your name before generating a wallpaper', 'warning');
            return;
        }
        const [width, height] = (document.getElementById('lockSizeSelect')?.value || '1080x1920').split('x').map(Number);
        const full = document.getElementById('lockFullCanvas') || document.createElement('canvas');
        full.width = width;
        full.height = height;
        await drawLockWallpaper(full, card, lockTemplate);
        const link = document.createElement('a');
        link.download = `folio-lock-screen-${width}x${height}.png`;
        link.href = full.toDataURL('image/png');
        link.click();
        showToast('Wallpaper saved', 'success');
    }

    function switchDcTab(tab) {
        document.querySelectorAll('.dc-tab').forEach((btn) => {
            const on = btn.dataset.dcTab === tab;
            btn.classList.toggle('is-active', on);
            btn.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        document.querySelectorAll('.dc-pane').forEach((pane) => {
            pane.classList.toggle('hidden', pane.dataset.dcPane !== tab);
        });
        if (tab === 'share') renderMyCardQr(readMyCardForm());
        if (tab === 'lock') renderLockPreview();
    }

    async function openPublicCard(slug) {
        document.body.classList.add('is-public-card');
        [scanContent, contactsContent, networkContent, myCardContent].forEach((el) => el?.classList.add('hidden'));
        publicCardContent?.classList.remove('hidden');
        publicCardContent?.classList.add('fade-in');
        chatWindow?.classList.add('hidden');

        let card = null;
        if (navigator.onLine) {
            try {
                const res = await fetch(`${API_URL}/profile/${encodeURIComponent(slug)}`);
                if (res.ok) {
                    const data = await res.json();
                    card = data.profile;
                }
            } catch (err) {
                /* fall back to local */
            }
        }
        if (!card) {
            const local = loadMyCard();
            const localSlug = slugifyCard(local.slug || local.name || userId || TEMP_USER_ID);
            if (localSlug === slug || slug === userId || slug === TEMP_USER_ID) card = local;
        }
        if (!card || !card.name) {
            const sub = document.getElementById('publicCardSub');
            if (sub) sub.textContent = 'This card is not available yet.';
            return;
        }
        publicCardData = { ...card, slug };
        fillDigitalCard(document.getElementById('publicCardPreview'), publicCardData);
        renderMyCardQr(publicCardData, document.getElementById('publicCardQrCanvas'));
        const sub = document.getElementById('publicCardSub');
        if (sub) sub.textContent = [card.title, card.company].filter(Boolean).join(' · ') || 'Save this contact to your phone';
    }

    document.querySelectorAll('.dc-tab').forEach((btn) => {
        btn.addEventListener('click', () => switchDcTab(btn.dataset.dcTab));
    });

    MY_CARD_FIELD_IDS.forEach((id) => {
        document.getElementById(id)?.addEventListener('input', () => {
            window.clearTimeout(myCardSyncTimer);
            myCardSyncTimer = window.setTimeout(refreshMyCardPreview, 80);
        });
    });
    document.getElementById('myCardAccent')?.addEventListener('input', refreshMyCardPreview);
    document.querySelectorAll('input[name="myCardQrMode"]').forEach((input) => {
        input.addEventListener('change', refreshMyCardPreview);
    });
    document.querySelectorAll('#myCardThemeRow [data-theme]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const stored = { ...readMyCardForm(), theme: btn.dataset.theme };
            saveMyCard(stored);
            fillMyCardForm(stored);
            refreshMyCardPreview();
        });
    });
    document.querySelectorAll('#myCardLayoutRow [data-layout]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const stored = { ...readMyCardForm(), layout: btn.dataset.layout };
            saveMyCard(stored);
            fillMyCardForm(stored);
            refreshMyCardPreview();
        });
    });
    document.querySelectorAll('#lockTemplateRow [data-lock-template]').forEach((btn) => {
        btn.addEventListener('click', () => {
            lockTemplate = btn.dataset.lockTemplate;
            document.querySelectorAll('#lockTemplateRow [data-lock-template]').forEach((b) => {
                b.classList.toggle('is-active', b === btn);
            });
            renderLockPreview();
        });
    });
    document.getElementById('lockSizeSelect')?.addEventListener('change', renderLockPreview);

    document.getElementById('myCardAvatarBtn')?.addEventListener('click', () => {
        document.getElementById('myCardAvatar')?.click();
    });
    document.getElementById('myCardAvatar')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const dataUrl = await compressAvatarFile(file);
            const stored = { ...readMyCardForm(), avatar: dataUrl };
            saveMyCard(stored);
            fillMyCardForm(stored);
            refreshMyCardPreview();
        } catch (err) {
            showToast('Could not use that photo', 'warning');
        }
    });
    document.getElementById('myCardAvatarClear')?.addEventListener('click', () => {
        const stored = { ...readMyCardForm(), avatar: '' };
        saveMyCard(stored);
        fillMyCardForm(stored);
        refreshMyCardPreview();
    });

    myCardBtn?.addEventListener('click', () => {
        closeAccountMenu();
        switchToTab('mycard');
    });
    document.getElementById('saveMyCardBtn')?.addEventListener('click', () => persistMyCard(readMyCardForm()));

    document.getElementById('shareMyCardBtn')?.addEventListener('click', async () => {
        const card = readMyCardForm();
        if (!(await persistMyCard(card, { toast: false }))) return;
        const url = myCardPublicUrl(card);
        try {
            if (navigator.share) {
                await navigator.share({ title: card.name || 'My card', text: contactShareText(card), url });
                showToast('Card shared', 'success');
                return;
            }
        } catch (err) {
            if (err && err.name === 'AbortError') return;
        }
        const result = await shareVCardContent(buildVCard({ ...card, profileUrl: url }), card, `${card.name}.vcf`);
        if (result === 'fallback') showToast('Card copied and downloaded', 'success');
        else if (result !== 'aborted') showToast('Card shared', 'success');
    });

    document.getElementById('copyMyCardUrlBtn')?.addEventListener('click', async () => {
        try {
            await copyTextToClipboard(myCardPublicUrl(readMyCardForm()));
            showToast('Link copied', 'success');
        } catch (err) {
            showToast('Clipboard blocked — copy the URL under the QR', 'warning');
        }
    });

    document.getElementById('downloadMyCardVcfBtn')?.addEventListener('click', async () => {
        const card = readMyCardForm();
        if (!card.name) {
            showToast('Add your name before downloading', 'warning');
            return;
        }
        await persistMyCard(card, { toast: false });
        await downloadProfileVcf(card, card.slug);
        showToast('vCard downloaded', 'success');
    });

    document.getElementById('downloadMyCardQrBtn')?.addEventListener('click', () => {
        const canvas = document.getElementById('myCardQrCanvas');
        if (!canvas) return;
        const link = document.createElement('a');
        link.download = 'folio-my-card-qr.png';
        link.href = canvas.toDataURL('image/png');
        link.click();
    });

    document.getElementById('downloadMyCardQrSvgBtn')?.addEventListener('click', () => {
        if (typeof QRCode === 'undefined') return;
        const card = readMyCardForm();
        QRCode.toString(qrPayloadForCard(card), {
            type: 'svg',
            margin: 1,
            color: { dark: '#1B2A4A', light: '#FFFFFF' },
            width: 512,
        }, (err, svg) => {
            if (err) {
                showToast('Could not export SVG', 'warning');
                return;
            }
            downloadBlob(new Blob([svg], { type: 'image/svg+xml' }), 'folio-my-card-qr.svg');
        });
    });

    document.getElementById('downloadLockBtn')?.addEventListener('click', downloadLockWallpaper);

    document.getElementById('publicSaveVcfBtn')?.addEventListener('click', async () => {
        if (!publicCardData) return;
        await downloadProfileVcf(publicCardData, publicCardData.slug);
        showToast('vCard downloaded', 'success');
    });

    // Register service worker + premium PWA experience (iOS + Android)
    const installAppBtn = document.getElementById('installAppBtn');
    const installBanner = document.getElementById('installBanner');
    const installBannerBtn = document.getElementById('installBannerBtn');
    const installBannerTitle = document.getElementById('installBannerTitle');
    const installBannerSub = document.getElementById('installBannerSub');
    const installSheet = document.getElementById('installSheet');
    const connectivityBar = document.getElementById('connectivityBar');
    const pwaUpdateBar = document.getElementById('pwaUpdateBar');
    let deferredInstallPrompt = null;
    let waitingWorker = null;

    function isStandaloneDisplay() {
        return window.matchMedia('(display-mode: standalone)').matches
            || window.navigator.standalone === true
            || document.referrer.includes('android-app://');
    }

    function isIosDevice() {
        return /iphone|ipad|ipod/i.test(navigator.userAgent)
            || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    }

    function isInstallDismissed() {
        const dismissed = localStorage.getItem('folio_install_dismissed');
        return Boolean(dismissed && Date.now() - Number(dismissed) < 7 * 86400000);
    }

    function markInstallDismissed() {
        localStorage.setItem('folio_install_dismissed', String(Date.now()));
    }

    function canOneTapInstall() {
        return Boolean(deferredInstallPrompt) && !isStandaloneDisplay();
    }

    function refreshInstallUi() {
        if (isStandaloneDisplay()) {
            document.body.classList.add('is-standalone');
            installAppBtn?.classList.add('hidden');
            installBanner?.classList.add('hidden');
            return;
        }
        installAppBtn?.classList.remove('hidden');
        if (isInstallDismissed()) {
            installBanner?.classList.add('hidden');
            return;
        }
        if (installBannerTitle) {
            installBannerTitle.textContent = canOneTapInstall()
                ? 'Install Folio'
                : (isIosDevice() ? 'Add Folio to Home Screen' : 'Install Folio');
        }
        if (installBannerSub) {
            installBannerSub.textContent = canOneTapInstall()
                ? 'One tap — opens like a phone app'
                : (isIosDevice()
                    ? 'Safari → Share → Add to Home Screen'
                    : 'Add to home screen for the app experience');
        }
        if (installBannerBtn) {
            installBannerBtn.textContent = canOneTapInstall()
                ? 'Install'
                : (isIosDevice() ? 'How to' : 'Install');
        }
        installBanner?.classList.remove('hidden');
    }

    function dismissBootSplash() {
        const boot = document.getElementById('folioBoot');
        if (!boot || boot.classList.contains('is-done')) return;
        requestAnimationFrame(() => {
            boot.classList.add('is-done');
            setTimeout(() => boot.remove(), 500);
        });
    }

    function showConnectivity(online) {
        if (!connectivityBar) return;
        if (online) {
            connectivityBar.textContent = 'Back online';
            connectivityBar.classList.remove('hidden', 'is-offline');
            connectivityBar.classList.add('is-online');
            setTimeout(() => connectivityBar.classList.add('hidden'), 2200);
            document.body.classList.remove('is-offline');
        } else {
            connectivityBar.textContent = 'Offline — showing cached contacts when available';
            connectivityBar.classList.remove('hidden', 'is-online');
            connectivityBar.classList.add('is-offline');
            document.body.classList.add('is-offline');
        }
    }

    function openInstallSheet() {
        if (!installSheet) return;
        const androidBlock = document.getElementById('installAndroidBlock');
        const iosBlock = document.getElementById('installIosBlock');
        const desktopBlock = document.getElementById('installDesktopBlock');
        androidBlock?.classList.add('hidden');
        iosBlock?.classList.add('hidden');
        desktopBlock?.classList.add('hidden');

        if (isIosDevice() && !isStandaloneDisplay()) {
            iosBlock?.classList.remove('hidden');
        } else if (deferredInstallPrompt) {
            androidBlock?.classList.remove('hidden');
        } else {
            desktopBlock?.classList.remove('hidden');
        }
        installSheet.classList.remove('hidden');
        document.body.style.overflow = 'hidden';
    }

    function closeInstallSheet() {
        installSheet?.classList.add('hidden');
        document.body.style.overflow = '';
    }

    async function promptNativeInstall() {
        if (!deferredInstallPrompt) {
            openInstallSheet();
            return;
        }
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        closeInstallSheet();
        refreshInstallUi();
        if (choice.outcome === 'accepted') {
            markInstallDismissed();
            installBanner?.classList.add('hidden');
            installAppBtn?.classList.add('hidden');
            showToast('Folio installed', 'success');
        }
    }

    function handleInstallCta() {
        // Android/Chrome: true one-tap native install when available.
        if (canOneTapInstall()) {
            promptNativeInstall();
            return;
        }
        // iOS (and fallbacks): Apple blocks programmatic install — show Share steps.
        openInstallSheet();
    }

    if (isStandaloneDisplay()) {
        document.body.classList.add('is-standalone');
        installAppBtn?.classList.add('hidden');
        installBanner?.classList.add('hidden');
    } else {
        setTimeout(() => {
            if (isStandaloneDisplay()) return;
            refreshInstallUi();
            // Soft nudge for first-time iPhone Safari users.
            if (isIosDevice() && !isInstallDismissed() && !localStorage.getItem('folio_ios_install_shown')) {
                localStorage.setItem('folio_ios_install_shown', '1');
                openInstallSheet();
            }
        }, 1600);
    }

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        refreshInstallUi();
    });

    window.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        markInstallDismissed();
        installAppBtn?.classList.add('hidden');
        installBanner?.classList.add('hidden');
        closeInstallSheet();
        showToast('Folio is on your home screen', 'success');
    });

    installAppBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeAccountMenu();
        handleInstallCta();
    });
    installBannerBtn?.addEventListener('click', handleInstallCta);
    document.getElementById('installBannerDismiss')?.addEventListener('click', () => {
        markInstallDismissed();
        installBanner?.classList.add('hidden');
    });
    document.getElementById('closeInstallSheet')?.addEventListener('click', () => {
        markInstallDismissed();
        closeInstallSheet();
        refreshInstallUi();
    });
    installSheet?.addEventListener('click', (e) => {
        if (e.target === installSheet) closeInstallSheet();
    });
    document.getElementById('confirmInstallBtn')?.addEventListener('click', promptNativeInstall);
    document.getElementById('confirmInstallDesktopBtn')?.addEventListener('click', promptNativeInstall);

    window.addEventListener('online', () => showConnectivity(true));
    window.addEventListener('offline', () => showConnectivity(false));
    if (!navigator.onLine) showConnectivity(false);

    // Deep links from manifest shortcuts
    try {
        const params = new URLSearchParams(window.location.search);
        const view = params.get('view');
        const cardSlug = params.get('card');
        if (cardSlug) {
            setTimeout(() => openPublicCard(cardSlug), 50);
        } else if (view === 'contacts' || view === 'scan' || view === 'network' || view === 'mycard') {
            setTimeout(() => switchToTab(view), 50);
        }
    } catch (e) { /* ignore */ }

    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js?v=52').then((reg) => {
            const showUpdate = (worker) => {
                waitingWorker = worker;
                pwaUpdateBar?.classList.remove('hidden');
                requestAnimationFrame(() => {
                    if (typeof fitNetworkAssistant === 'function') fitNetworkAssistant();
                });
            };

            if (reg.waiting) showUpdate(reg.waiting);

            reg.addEventListener('updatefound', () => {
                const worker = reg.installing;
                if (!worker) return;
                worker.addEventListener('statechange', () => {
                    if (worker.state === 'installed' && navigator.serviceWorker.controller) {
                        showUpdate(worker);
                    }
                });
            });

            // Periodic update check while app is open
            setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
        }).catch((err) => {
            console.warn('Service worker registration failed:', err);
        });

        navigator.serviceWorker.addEventListener('controllerchange', () => {
            // Reloaded after SKIP_WAITING
        });

        document.getElementById('pwaRefreshBtn')?.addEventListener('click', () => {
            if (waitingWorker) {
                waitingWorker.postMessage({ type: 'SKIP_WAITING' });
            }
            window.location.reload();
        });
    }

    // Boot splash: keep until auth restore finishes (fallback max wait)
    window.addEventListener('load', () => {
        if (authReady) dismissBootSplash();
    });
    setTimeout(() => {
        if (!authReady) setBootStatus('Still connecting…');
    }, 4000);
    setTimeout(dismissBootSplash, 15000);
});