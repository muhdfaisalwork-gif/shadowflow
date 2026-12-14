import { type FC, useState, useMemo, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  X,
  Search,
  LayoutGrid,
  Sparkles,
  MessageSquare,
  Mail,
  Database,
  Terminal,
  Briefcase,
  Key,
  ArrowRight,
  TrendingUp,
  FlaskConical,
  Loader2,
  Workflow,
  Globe,
  ShoppingCart,
  FolderOpen,
  Share2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/hooks/use-toast';
import { useWorkflowStore, createNewWorkflow } from '@/lib/store';
import {
  TEMPLATE_CATEGORIES,
  TEMPLATE_SEEDS,
  hydrateTemplate,
  loadExternalTemplateCatalog,
  loadExternalTemplateWorkflow,
  type ExternalTemplateCatalog,
  type ExternalTemplateMeta,
  type TemplateSeed,
} from '@/lib/templates/templateRegistry';
import type { WorkflowNode, WorkflowEdge } from '@/types/workflow';

export interface TemplateHubModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImport?: (
    name: string,
    description: string,
    nodes: WorkflowNode[],
    edges: WorkflowEdge[]
  ) => void;
}

const PAGE_SIZE = 48;

interface UnifiedTemplateItem {
  id: string;
  name: string;
  description: string;
  category: string;
  vertical: string;
  targetOutcome?: string;
  tags: string[];
  nodeCount: number;
  credentialCount?: number;
  source: 'curated' | 'community';
  seed?: TemplateSeed;
  externalMeta?: ExternalTemplateMeta;
}

const categoryIconMap: Record<string, typeof Sparkles> = {
  'AI & Autonomous Agents': Sparkles,
  'AI Agent Development': Sparkles,
  'Messaging & Bots': MessageSquare,
  'Communication & Messaging': MessageSquare,
  'Email & CRM': Mail,
  'CRM & Sales': Mail,
  'Databases & Storage': Database,
  'Data Processing & Analysis': Database,
  'Cloud Storage & File Management': FolderOpen,
  'DevOps & Webhooks': Terminal,
  'Technical Infrastructure & DevOps': Terminal,
  'Industry Verticals': Briefcase,
  'Business Process Automation': Workflow,
  'E-commerce & Retail': ShoppingCart,
  'Social Media Management': Share2,
  'Web Scraping & Data Extraction': Globe,
  'n8n Core Test Fixtures': FlaskConical,
};

const categoryColorMap: Record<string, string> = {
  'AI & Autonomous Agents': 'bg-purple-500/15 text-purple-400 border-purple-500/30',
  'AI Agent Development': 'bg-purple-500/15 text-purple-400 border-purple-500/30',
  'Messaging & Bots': 'bg-blue-500/15 text-blue-400 border-blue-500/30',
  'Communication & Messaging': 'bg-blue-500/15 text-blue-400 border-blue-500/30',
  'Email & CRM': 'bg-rose-500/15 text-rose-400 border-rose-500/30',
  'CRM & Sales': 'bg-rose-500/15 text-rose-400 border-rose-500/30',
  'Databases & Storage': 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
  'Data Processing & Analysis': 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
  'Cloud Storage & File Management': 'bg-teal-500/15 text-teal-400 border-teal-500/30',
  'DevOps & Webhooks': 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  'Technical Infrastructure & DevOps': 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  'Industry Verticals': 'bg-cyan-500/15 text-cyan-400 border-cyan-500/30',
  'Business Process Automation': 'bg-indigo-500/15 text-indigo-400 border-indigo-500/30',
  'E-commerce & Retail': 'bg-orange-500/15 text-orange-400 border-orange-500/30',
  'Social Media Management': 'bg-sky-500/15 text-sky-400 border-sky-500/30',
  'Web Scraping & Data Extraction': 'bg-lime-500/15 text-lime-400 border-lime-500/30',
  'n8n Core Test Fixtures': 'bg-pink-500/15 text-pink-400 border-pink-500/30',
};

const CURATED_ITEMS: UnifiedTemplateItem[] = TEMPLATE_SEEDS.map((seed) => {
  const rawNodes = Array.isArray(seed.rawN8n?.nodes) ? seed.rawN8n.nodes : [];
  const execCount = rawNodes.filter((n) => n?.type !== 'n8n-nodes-base.stickyNote').length;
  const credCount = rawNodes.filter((n) => n?.credentials && Object.keys(n.credentials).length > 0).length;
  return {
    id: seed.id,
    name: seed.name,
    description: seed.description,
    category: seed.category,
    vertical: seed.vertical,
    targetOutcome: seed.targetOutcome,
    tags: seed.tags || [],
    nodeCount: execCount || rawNodes.length,
    credentialCount: credCount,
    source: 'curated',
    seed,
  };
});

const TemplateHubModal: FC<TemplateHubModalProps> = ({
  isOpen,
  onClose,
  onImport,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [visibleCount, setVisibleCount] = useState<number>(PAGE_SIZE);
  const [externalCatalog, setExternalCatalog] = useState<ExternalTemplateCatalog | null>(null);
  const [isLoadingCatalog, setIsLoadingCatalog] = useState(false);
  const [cloningId, setCloningId] = useState<string | null>(null);
  const { setWorkflow } = useWorkflowStore();
  const { toast } = useToast();

  useEffect(() => {
    if (!isOpen || externalCatalog) return;
    let cancelled = false;
    setIsLoadingCatalog(true);
    loadExternalTemplateCatalog()
      .then((catalog) => {
        if (!cancelled && catalog) {
          setExternalCatalog(catalog);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingCatalog(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, externalCatalog]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [searchQuery, selectedCategory]);

  const allItems = useMemo<UnifiedTemplateItem[]>(() => {
    if (!externalCatalog?.workflows?.length) {
      return CURATED_ITEMS;
    }
    const communityItems: UnifiedTemplateItem[] = externalCatalog.workflows.map((wf) => ({
      id: wf.id,
      name: wf.name,
      description: wf.description,
      category: wf.category,
      vertical: wf.vertical,
      targetOutcome: `${wf.triggerType} • ${wf.complexity} complexity`,
      tags: Array.from(new Set([...(wf.integrations || []), ...(wf.tags || [])])),
      nodeCount: wf.nodeCount,
      source: 'community',
      externalMeta: wf,
    }));
    return [...CURATED_ITEMS, ...communityItems];
  }, [externalCatalog]);

  const allCategories = useMemo<string[]>(() => {
    const set = new Set<string>(TEMPLATE_CATEGORIES);
    if (externalCatalog?.categories) {
      for (const c of externalCatalog.categories) {
        if (c) set.add(c);
      }
    }
    return Array.from(set);
  }, [externalCatalog]);

  const filteredItems = useMemo(() => {
    if (!isOpen) return [];
    const q = searchQuery.trim().toLowerCase();
    return allItems.filter((item) => {
      if (selectedCategory !== 'All' && item.category.toLowerCase() !== selectedCategory.toLowerCase()) {
        return false;
      }
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.vertical.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        item.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [isOpen, allItems, searchQuery, selectedCategory]);

  const visibleItems = useMemo(
    () => filteredItems.slice(0, visibleCount),
    [filteredItems, visibleCount]
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown);
      return () => window.removeEventListener('keydown', handleKeyDown);
    }
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleCloneTemplate = async (item: UnifiedTemplateItem) => {
    if (cloningId) return;
    setCloningId(item.id);
    try {
      const template =
        item.source === 'curated' && item.seed
          ? hydrateTemplate(item.seed)
          : await loadExternalTemplateWorkflow(item.externalMeta!);

      if (onImport) {
        onImport(template.name, template.description, template.nodes, template.edges);
      } else {
        setWorkflow({
          ...createNewWorkflow(),
          name: template.name,
          description: template.description,
          nodes: template.nodes,
          edges: template.edges,
        });
      }

      toast({
        title: 'Production Template Cloned to Canvas',
        description: `Loaded "${template.name}" (${template.nodes.length} nodes).`,
      });
      onClose();
    } catch (err) {
      toast({
        title: 'Failed to Load Template',
        description: err instanceof Error ? err.message : 'Unable to fetch or parse workflow JSON.',
        variant: 'destructive',
      });
    } finally {
      setCloningId(null);
    }
  };

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 bg-background/80 backdrop-blur-sm z-50 flex items-center justify-center p-4"
        onClick={onClose}
      >
        <motion.div
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.96 }}
          onClick={(e) => e.stopPropagation()}
          className="bg-card border border-border rounded-2xl shadow-2xl w-full max-w-6xl max-h-[88vh] h-[88vh] overflow-hidden flex flex-col"
        >
          {/* Header */}
          <div className="p-6 border-b border-border bg-gradient-to-r from-primary/10 via-transparent to-purple-500/10 shrink-0">
            <div className="flex items-center justify-between mb-4">
              <div>
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h2 className="text-2xl font-bold">Enterprise Template Ecosystem</h2>
                  <Badge variant="default" className="text-xs" data-testid="template-total-badge">
                    {allItems.length.toLocaleString()} Production Templates
                  </Badge>
                  {isLoadingCatalog && (
                    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      Loading n8n library...
                    </span>
                  )}
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  Powered by ShadowFlow Originals, Zie619/n8n-workflows & awesome-n8n-templates • 1-click clone to canvas with topological layout
                </p>
              </div>
              <Button variant="ghost" size="icon" aria-label="Close templates" onClick={onClose} className="h-8 w-8 hover:bg-muted/80 z-20">
                <X className="h-5 w-5" />
              </Button>
            </div>

            {/* Search & Category Filter Pills */}
            <div className="flex flex-col gap-3">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder={`Search ${allItems.length.toLocaleString()} templates by name, service (Slack, Claude, Supabase, Shopify, Telegram), or category...`}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-10 h-9 text-sm bg-background/70"
                />
              </div>

              <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto pr-1">
                <Button
                  variant={selectedCategory === 'All' ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setSelectedCategory('All')}
                  className="h-8 text-xs"
                >
                  <LayoutGrid className="h-3.5 w-3.5 mr-1.5" />
                  All ({allItems.length.toLocaleString()})
                </Button>
                {allCategories.map((category) => {
                  const Icon = categoryIconMap[category] || LayoutGrid;
                  return (
                    <Button
                      key={category}
                      variant={selectedCategory === category ? 'default' : 'outline'}
                      size="sm"
                      onClick={() => setSelectedCategory(category)}
                      className="h-8 text-xs"
                    >
                      <Icon className="h-3.5 w-3.5 mr-1.5" />
                      {category}
                    </Button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Templates Grid */}
          <div className="flex-1 min-h-0 overflow-y-auto p-6 scroll-smooth overscroll-contain">
            {filteredItems.length === 0 ? (
              <div className="text-center py-12">
                <LayoutGrid className="h-12 w-12 text-muted-foreground mx-auto mb-3 opacity-40" />
                <h3 className="text-base font-semibold mb-1">No matching templates</h3>
                <p className="text-xs text-muted-foreground">
                  Try searching for another service or selecting "All" categories.
                </p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {visibleItems.map((template) => {
                    const Icon = categoryIconMap[template.category] || LayoutGrid;
                    const badgeStyle =
                      categoryColorMap[template.category] ||
                      'bg-primary/10 text-primary border-primary/20';
                    const isCloningThis = cloningId === template.id;

                    return (
                      <div
                        key={template.id}
                        data-testid={`template-card-${template.id}`}
                        onClick={() => handleCloneTemplate(template)}
                        className="group p-4 rounded-xl border border-border/70 bg-background/40 hover:border-primary/60 hover:bg-card/90 hover:shadow-lg transition-all cursor-pointer flex flex-col justify-between"
                      >
                        <div>
                          <div className="flex items-start justify-between gap-2 mb-2.5">
                            <div className={`p-2 rounded-lg border ${badgeStyle}`}>
                              <Icon className="h-4 w-4" />
                            </div>
                            <Badge variant="secondary" className="text-[10px] max-w-[160px] truncate">
                              {template.vertical || template.category}
                            </Badge>
                          </div>

                          <h3 className="font-semibold text-sm mb-1.5 group-hover:text-primary transition-colors line-clamp-1">
                            {template.name}
                          </h3>
                          <p className="text-xs text-muted-foreground mb-3 line-clamp-2">
                            {template.description}
                          </p>

                          {template.targetOutcome && (
                            <div className="flex items-center gap-1.5 text-[11px] text-emerald-400 bg-emerald-500/10 px-2 py-1 rounded-md mb-3">
                              <TrendingUp className="w-3 h-3 shrink-0" />
                              <span className="truncate">{template.targetOutcome}</span>
                            </div>
                          )}
                        </div>

                        <div className="pt-2.5 border-t border-border/40 flex items-center justify-between text-[11px] text-muted-foreground">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-foreground">
                              {template.nodeCount} nodes
                            </span>
                            {template.credentialCount && template.credentialCount > 0 ? (
                              <span className="inline-flex items-center gap-0.5 text-amber-400">
                                <Key className="w-3 h-3" />
                                {template.credentialCount} keys
                              </span>
                            ) : null}
                          </div>
                          <span className="text-primary font-medium inline-flex items-center gap-1 group-hover:translate-x-0.5 transition-transform">
                            {isCloningThis ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                Loading...
                              </>
                            ) : (
                              <>
                                Clone to Canvas
                                <ArrowRight className="w-3 h-3" />
                              </>
                            )}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {visibleCount < filteredItems.length && (
                  <div className="mt-6 flex flex-col items-center gap-2">
                    <p className="text-xs text-muted-foreground">
                      Showing {visibleItems.length.toLocaleString()} of {filteredItems.length.toLocaleString()} matching templates
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                    >
                      Load more templates
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
};

export default TemplateHubModal;
