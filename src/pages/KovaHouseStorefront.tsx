import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ChevronDown, Gift, Heart, Leaf, Menu, Search, ShieldCheck, ShoppingBag, Sparkles, Truck } from 'lucide-react';
import { useTenant } from '../context/TenantContext';

type DemoProduct = {
  id: string;
  name: string;
  telugu: string;
  category: string;
  description: string;
  weights: string[];
};

const DEMO_PRODUCTS: DemoProduct[] = [
  { id: 'palakova', name: 'Maruteru Palakova', telugu: 'మార్తేరు పాలకోవా', category: 'Signature sweets', description: 'A signature product preview. Ingredients, process and product claims await owner approval.', weights: ['250g', '500g', '1kg'] },
  { id: 'dry-fruit-kova', name: 'Dry Fruit Kova', telugu: 'డ్రై ఫ్రూట్ కోవా', category: 'Premium collection', description: 'Placeholder catalogue entry. Recipe, allergens and availability are not yet confirmed.', weights: ['250g', '500g', '1kg'] },
  { id: 'kova-bites', name: 'Kova Bites', telugu: 'కోవా బైట్స్', category: 'Gift boxes', description: 'Placeholder catalogue entry. Final pack sizes and product details require owner approval.', weights: ['250g', '500g', '1kg'] },
];

const categories = ['All sweets', 'Signature sweets', 'Premium collection', 'Gift boxes'];

const KovaHouseStorefront: React.FC = () => {
  const { tenantInfo } = useTenant();
  const [activeCategory, setActiveCategory] = useState('All sweets');
  const [search, setSearch] = useState('');
  const [selectedWeights, setSelectedWeights] = useState<Record<string, string>>({});
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const products = useMemo(() => DEMO_PRODUCTS.filter((product) => {
    const categoryMatch = activeCategory === 'All sweets' || product.category === activeCategory;
    const query = search.trim().toLowerCase();
    const searchMatch = !query || [product.name, product.telugu, product.category].some((value) => value.toLowerCase().includes(query));
    return categoryMatch && searchMatch;
  }), [activeCategory, search]);

  const storeName = tenantInfo?.name || 'Kova House';

  return (
    <div className="min-h-[100dvh] overflow-x-hidden bg-[#F8F4EC] text-[#39271D]" style={{ fontFamily: 'Georgia, "Times New Roman", serif' }}>
      <div className="bg-[#39271D] px-4 py-2 text-center text-[10px] font-semibold uppercase tracking-[0.22em] text-[#E7D2A3] sm:text-xs">
        The Taste of Marteru · Traditional Andhra sweets
      </div>

      <header className="sticky top-0 z-40 border-b border-[#6B4B35]/10 bg-[#F8F4EC]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-4 sm:px-8">
          <Link to="/k/kova-house" className="group flex items-center gap-3" aria-label="Kova House home">
            <span className="flex h-11 w-11 items-center justify-center rounded-full border border-[#B99A5B] text-xl text-[#9B7940]">K</span>
            <span>
              <span className="block text-xl font-semibold tracking-[0.08em]">KOVA HOUSE</span>
              <span className="block text-[9px] uppercase tracking-[0.28em] text-[#8D725D]">The Taste of Marteru</span>
            </span>
          </Link>
          <nav className="hidden items-center gap-8 text-xs uppercase tracking-[0.16em] md:flex">
            <a href="#story" className="transition hover:text-[#9B7940]">Our story</a>
            <a href="#collection" className="transition hover:text-[#9B7940]">Collection</a>
            <a href="#gifting" className="transition hover:text-[#9B7940]">Gifting</a>
          </nav>
          <div className="flex items-center gap-2">
            <span className="hidden rounded-full border border-[#B99A5B]/40 px-3 py-2 text-[10px] uppercase tracking-widest text-[#80633B] sm:inline-flex">Preview store</span>
            <button className="rounded-full border border-[#6B4B35]/20 p-2 md:hidden" onClick={() => setMobileMenuOpen(!mobileMenuOpen)} aria-label="Toggle navigation"><Menu size={18} /></button>
            <a href="#collection" className="flex items-center gap-2 rounded-full bg-[#39271D] px-4 py-2.5 text-[10px] font-semibold uppercase tracking-widest text-[#F8F4EC] transition hover:bg-[#5A3C2A]">
              <ShoppingBag size={14} /> Explore
            </a>
          </div>
        </div>
        {mobileMenuOpen && <nav className="flex gap-6 border-t border-[#6B4B35]/10 px-5 py-4 text-xs uppercase tracking-widest md:hidden"><a href="#story" onClick={() => setMobileMenuOpen(false)}>Our story</a><a href="#collection" onClick={() => setMobileMenuOpen(false)}>Collection</a><a href="#gifting" onClick={() => setMobileMenuOpen(false)}>Gifting</a></nav>}
      </header>

      <main>
        <section className="relative isolate overflow-hidden">
          <div className="absolute inset-0 -z-10 bg-[radial-gradient(ellipse_at_75%_35%,rgba(185,154,91,0.22),transparent_42%),linear-gradient(120deg,#F8F4EC_0%,#F1E7D6_100%)]" />
          <div className="mx-auto grid min-h-[610px] max-w-7xl items-center gap-10 px-5 py-16 sm:px-8 lg:grid-cols-[1.05fr_.95fr] lg:py-24">
            <div className="max-w-2xl">
              <div className="mb-6 inline-flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.25em] text-[#967743]"><Sparkles size={13} /> A heritage of sweetness</div>
              <h1 className="text-5xl font-medium leading-[1.08] tracking-[-0.045em] sm:text-6xl lg:text-7xl">A little taste of <span className="italic text-[#9B7940]">Maruteru.</span></h1>
              <p className="mt-7 max-w-lg font-sans text-sm leading-7 text-[#735C4B] sm:text-base">Discover the Kova House collection — a premium traditional Andhra sweets experience, thoughtfully presented for sharing and gifting.</p>
              <div className="mt-9 flex flex-wrap items-center gap-4">
                <a href="#collection" className="inline-flex items-center gap-3 rounded-full bg-[#39271D] px-7 py-4 font-sans text-[10px] font-semibold uppercase tracking-[0.18em] text-[#F8F4EC] transition hover:-translate-y-0.5 hover:bg-[#5A3C2A]">Discover the collection <ArrowRight size={15} /></a>
                <span className="font-sans text-[10px] uppercase tracking-[0.16em] text-[#8B735F]">మార్తేరు రుచి</span>
              </div>
              <p className="mt-8 font-sans text-[10px] uppercase tracking-[0.15em] text-[#9A8979]">Store preview · Product details and ordering are being prepared</p>
            </div>
            <div className="relative mx-auto w-full max-w-[510px]">
              <div className="absolute -inset-5 rounded-[48%] border border-[#B99A5B]/40" />
              <div className="relative flex aspect-[4/4.4] flex-col items-center justify-center overflow-hidden rounded-[46%_46%_42%_42%] border border-[#B99A5B]/50 bg-[radial-gradient(ellipse_at_50%_42%,#E9D8B7_0%,#D8C29B_42%,#A98A5D_100%)] p-8 text-center shadow-[0_25px_70px_rgba(57,39,29,0.16)]">
                <div className="absolute inset-4 rounded-[46%_46%_42%_42%] border border-white/50" />
                <div className="relative flex h-36 w-36 items-center justify-center rounded-full border border-[#7C5B34]/40 bg-[#F7EBD4]/70 shadow-inner sm:h-44 sm:w-44">
                  <span className="text-7xl text-[#8B6639] sm:text-8xl">K</span>
                </div>
                <span className="relative mt-7 text-xs uppercase tracking-[0.28em] text-[#5A4029]">Kova House</span>
                <span className="relative mt-2 text-[10px] uppercase tracking-[0.2em] text-[#6F573B]">The Taste of Marteru</span>
                <span className="relative mt-8 rounded-full border border-[#6F573B]/30 px-4 py-2 font-sans text-[9px] uppercase tracking-[0.2em] text-[#6F573B]">Authentic product photography pending</span>
              </div>
            </div>
          </div>
        </section>

        <section className="border-y border-[#6B4B35]/10 bg-[#FDFBF6]">
          <div className="mx-auto grid max-w-7xl grid-cols-1 divide-y divide-[#6B4B35]/10 px-5 py-5 sm:grid-cols-3 sm:divide-x sm:divide-y-0 sm:px-8">
            <div className="flex items-center justify-center gap-3 py-3 text-center"><Leaf className="text-[#9B7940]" size={18} /><span className="text-[10px] uppercase tracking-[0.16em]">Traditional sweets collection</span></div>
            <div className="flex items-center justify-center gap-3 py-3 text-center"><Gift className="text-[#9B7940]" size={18} /><span className="text-[10px] uppercase tracking-[0.16em]">Celebrations & gifting</span></div>
            <div className="flex items-center justify-center gap-3 py-3 text-center"><ShieldCheck className="text-[#9B7940]" size={18} /><span className="text-[10px] uppercase tracking-[0.16em]">Owner-verified product details</span></div>
          </div>
        </section>

        <section id="story" className="mx-auto grid max-w-7xl gap-8 px-5 py-20 sm:px-8 lg:grid-cols-2 lg:gap-20 lg:py-28">
          <div>
            <span className="text-[10px] uppercase tracking-[0.25em] text-[#9B7940]">A sweet tradition</span>
            <h2 className="mt-5 text-4xl font-medium leading-tight tracking-[-0.035em] sm:text-5xl">Rooted in tradition.<br /><span className="italic text-[#9B7940]">Made to be shared.</span></h2>
          </div>
          <div className="flex flex-col justify-center">
            <p className="font-sans text-sm leading-8 text-[#735C4B]">Kova House celebrates the much-loved Maruteru palakova tradition. This digital storefront is being prepared with the care that a heritage sweets brand deserves.</p>
            <p className="mt-4 font-sans text-xs leading-6 text-[#9A8979]">The owner will confirm the brand story, sourcing, preparation details and all product information before the store opens for orders.</p>
          </div>
        </section>

        <section id="collection" className="bg-[#EFE6D8] px-5 py-20 sm:px-8 lg:py-24">
          <div className="mx-auto max-w-7xl">
            <div className="flex flex-col justify-between gap-6 sm:flex-row sm:items-end">
              <div><span className="text-[10px] uppercase tracking-[0.25em] text-[#9B7940]">The collection</span><h2 className="mt-3 text-4xl font-medium tracking-[-0.035em] sm:text-5xl">Explore our sweets</h2><p className="mt-3 font-sans text-xs text-[#806A57]">Demo catalogue · All products and variants require owner approval.</p></div>
              <label className="flex items-center gap-3 border-b border-[#8C735B]/40 pb-2"><Search size={16} className="text-[#9B7940]" /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search collection" className="w-48 bg-transparent font-sans text-xs outline-none placeholder:text-[#9A8979]" /></label>
            </div>
            <div className="mt-9 flex gap-2 overflow-x-auto pb-2">{categories.map((category) => <button key={category} onClick={() => setActiveCategory(category)} className={`whitespace-nowrap rounded-full border px-5 py-3 font-sans text-[9px] uppercase tracking-[0.13em] transition ${activeCategory === category ? 'border-[#39271D] bg-[#39271D] text-[#F8F4EC]' : 'border-[#8C735B]/30 text-[#735C4B] hover:border-[#9B7940]'}`}>{category}</button>)}</div>
            <div className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {products.map((product, index) => (
                <article key={product.id} className="group overflow-hidden border border-[#8C735B]/20 bg-[#FBF8F1] transition duration-300 hover:-translate-y-1 hover:shadow-[0_18px_40px_rgba(57,39,29,0.09)]">
                  <div className="relative flex aspect-[4/3] items-center justify-center overflow-hidden bg-[radial-gradient(ellipse_at_50%_50%,#E8D8BA_0%,#D9C5A1_55%,#C4AA7C_100%)]">
                    <div className="absolute inset-4 border border-white/50" />
                    <div className="text-center"><span className="block text-5xl text-[#8B6639]">{index === 0 ? 'కో' : index === 1 ? 'K' : '✧'}</span><span className="mt-3 block font-sans text-[8px] uppercase tracking-[0.2em] text-[#6F573B]">Product photograph pending</span></div>
                    <span className="absolute left-4 top-4 bg-[#F8F4EC]/90 px-3 py-2 font-sans text-[8px] uppercase tracking-[0.16em] text-[#80633B]">Demo product</span>
                  </div>
                  <div className="p-5">
                    <div className="flex items-start justify-between gap-3"><div><h3 className="text-xl">{product.name}</h3><p className="mt-1 text-xs text-[#9B7940]">{product.telugu}</p></div><span className="mt-1 text-[9px] uppercase tracking-widest text-[#9A8979]">Preview</span></div>
                    <p className="mt-4 min-h-12 font-sans text-xs leading-6 text-[#806A57]">{product.description}</p>
                    <label className="mt-4 flex items-center justify-between border-y border-[#8C735B]/20 py-3 font-sans text-[9px] uppercase tracking-widest text-[#806A57]">Pack size <span className="relative flex items-center gap-2"><select value={selectedWeights[product.id] || '250g'} onChange={(event) => setSelectedWeights((current) => ({ ...current, [product.id]: event.target.value }))} className="appearance-none bg-transparent pr-5 text-right text-[#39271D] outline-none">{product.weights.map((weight) => <option key={weight} value={weight}>{weight}</option>)}</select><ChevronDown size={12} className="pointer-events-none absolute right-0" /></span></label>
                    <div className="mt-4 flex items-center justify-between"><span className="font-sans text-xs text-[#8C735B]">Price to be confirmed</span><span className="rounded-full border border-[#B99A5B]/50 px-3 py-2 font-sans text-[8px] uppercase tracking-widest text-[#8B6639]">Coming soon</span></div>
                  </div>
                </article>
              ))}
            </div>
            {products.length === 0 && <p className="py-16 text-center font-sans text-sm text-[#806A57]">No demo products match your search.</p>}
          </div>
        </section>

        <section id="gifting" className="mx-auto max-w-7xl px-5 py-20 sm:px-8 lg:py-24">
          <div className="relative overflow-hidden bg-[#39271D] px-7 py-12 text-[#F8F4EC] sm:px-14 sm:py-16">
            <div className="absolute -right-12 -top-24 h-72 w-72 rounded-full border border-[#B99A5B]/30" /><div className="absolute -right-2 -top-14 h-52 w-52 rounded-full border border-[#B99A5B]/20" />
            <div className="relative max-w-2xl"><span className="text-[10px] uppercase tracking-[0.25em] text-[#D6BD86]">Made for moments</span><h2 className="mt-4 text-4xl leading-tight sm:text-5xl">A thoughtful gift,<br /><span className="italic text-[#D6BD86]">a sweeter celebration.</span></h2><p className="mt-5 max-w-lg font-sans text-sm leading-7 text-white/65">Wedding favours, corporate gifting and celebration orders will be available after the owner confirms pack options, minimum quantities and fulfilment schedules.</p><span className="mt-8 inline-flex items-center gap-3 border border-[#D6BD86]/50 px-5 py-3 font-sans text-[9px] uppercase tracking-[0.18em] text-[#D6BD86]">Bulk enquiries opening soon <ArrowRight size={14} /></span></div>
          </div>
        </section>

        <section className="border-t border-[#6B4B35]/10 bg-[#FDFBF6] px-5 py-10 sm:px-8">
          <div className="mx-auto flex max-w-7xl flex-col items-center justify-between gap-4 text-center sm:flex-row sm:text-left"><div><p className="text-lg tracking-[0.1em]">KOVA HOUSE</p><p className="mt-1 font-sans text-[9px] uppercase tracking-[0.2em] text-[#9A8979]">The Taste of Marteru</p></div><p className="font-sans text-[10px] text-[#9A8979]">© {new Date().getFullYear()} Kova House. Store preview powered by BhojanOS.</p><div className="flex items-center gap-2 font-sans text-[9px] uppercase tracking-widest text-[#806A57]"><Truck size={14} /> Delivery options coming soon</div></div>
        </section>
      </main>
    </div>
  );
};

export default KovaHouseStorefront;
