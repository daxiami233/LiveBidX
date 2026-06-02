import { type ChangeEvent, type FormEvent, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ImagePlus } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { PageTitle } from "../../components/ui/PageTitle";
import { Tag } from "../../components/ui/Tag";
import { resolveImageUrl, uploadProductImage } from "../../api/client";
import type { Notice, Product, ProductForm } from "../../types/merchant";
import { money } from "../../utils/money";

const defaultPreviewImage = resolveImageUrl("/uploads/system/default-product.svg");
const categoryOptions = [
  "水果生鲜",
  "海鲜水产",
  "休闲食品",
  "酒水饮料",
  "美妆个护",
  "家居日用",
  "数码家电",
  "珠宝饰品",
  "服饰鞋包",
  "母婴玩具",
  "宠物用品",
  "图书文具"
];

type ProductEditorPageProps = {
  products: Product[];
  saveProduct: (form: ProductForm, productId?: string) => Promise<boolean>;
  onNotice: (text: string, tone?: Notice["tone"]) => void;
};

export function ProductEditorPage({ products, saveProduct, onNotice }: ProductEditorPageProps) {
  const navigate = useNavigate();
  const { id } = useParams();
  const editing = products.find((item) => item.id === id);
  const [saving, setSaving] = useState(false);
  const [previewImage, setPreviewImage] = useState(editing?.image ?? "");
  const [previewFileUrl, setPreviewFileUrl] = useState<string | null>(null);
  const [form, setForm] = useState<ProductForm>({
    title: editing?.title ?? "",
    category: editing?.category ?? "",
    image: editing?.image ?? "",
    description: editing?.description ?? "",
    startPrice: String(editing?.startPrice ?? ""),
    increment: String(editing?.increment ?? ""),
    capPrice: String(editing?.capPrice ?? ""),
    duration: String(editing?.duration ?? ""),
    autoExtend: String(editing?.autoExtend ?? ""),
    shipping: editing ? editing.shippingFee > 0 ? "不包邮" : "包邮" : "",
    shippingFee: editing?.shippingFee ? String(editing.shippingFee) : ""
  });
  const shippingText = form.shipping === "不包邮"
    ? form.shippingFee
      ? `运费 ¥${form.shippingFee}`
      : "运费待设置"
    : "包邮";

  useEffect(() => {
    return () => {
      if (previewFileUrl) URL.revokeObjectURL(previewFileUrl);
    };
  }, [previewFileUrl]);

  function update<K extends keyof ProductForm>(key: K, value: ProductForm[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function uploadImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      onNotice("图片大小不能超过 5MB", "danger");
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    if (previewFileUrl) URL.revokeObjectURL(previewFileUrl);
    setPreviewFileUrl(objectUrl);
    setPreviewImage(objectUrl);
    void uploadProductImage(file)
      .then(({ imageUrl }) => {
        update("image", imageUrl);
        setPreviewImage(resolveImageUrl(imageUrl));
        onNotice("图片已上传");
      })
      .catch((error) => {
        setPreviewImage(editing?.image ?? defaultPreviewImage);
        update("image", editing?.image ?? "");
        onNotice(error instanceof Error ? error.message : "图片上传失败", "danger");
      });
  }

  async function submit() {
    if (saving) return;
    setSaving(true);
    try {
      if (await saveProduct(form, editing?.id)) {
        navigate("/auction/products", { state: { tab: "pending" } });
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <PageTitle
        eyebrow="竞拍商品"
        title={editing ? "编辑商品" : "新增商品"}
        actions={
          <Button tone="primary" onClick={submit} disabled={saving}>{saving ? "保存中..." : "保存商品"}</Button>
        }
      />
      <div className="editor-layout">
        <form className="form-stack" onSubmit={(event: FormEvent) => event.preventDefault()}>
          <section className="panel form-panel product-basic-panel">
            <h2>商品基础信息</h2>
            <label className="field full">
              <span>商品标题 <b>*</b></span>
              <input value={form.title} onChange={(event) => update("title", event.target.value)} placeholder="请输入商品标题，建议在30字以内" />
            </label>
            <div className="form-grid two product-basic-grid">
              <label className="field">
                <span>商品类目 <b>*</b></span>
                <select value={form.category} onChange={(event) => update("category", event.target.value)} required>
                  <option value="">请选择商品类目</option>
                  {categoryOptions.map((option) => <option key={option} value={option}>{option}</option>)}
                </select>
              </label>
              <label className="field">
                <span>商品主图 <b>*</b></span>
                <div className="upload-box">
                  <input type="file" accept="image/png,image/jpeg" onChange={uploadImage} />
                  {previewImage ? <img src={previewImage} alt="商品预览" /> : <ImagePlus size={28} />}
                  <span>上传图片，支持 JPG/PNG，大小不超过 5MB</span>
                </div>
              </label>
            </div>
            <label className="field full">
              <span>简短描述</span>
              <textarea value={form.description} onChange={(event) => update("description", event.target.value)} placeholder="请输入商品简短描述，帮助买家了解商品卖点" />
            </label>
          </section>

          <section className="panel form-panel">
            <h2>竞拍规则配置</h2>
            <div className="form-grid three">
              <label><span>起拍价 <b>*</b></span><input type="number" min="1" inputMode="numeric" value={form.startPrice} onChange={(event) => update("startPrice", event.target.value)} placeholder="￥ 请输入" /></label>
              <label><span>加价幅度 <b>*</b></span><input type="number" min="1" inputMode="numeric" value={form.increment} onChange={(event) => update("increment", event.target.value)} placeholder="￥ 请输入" /></label>
              <label><span>封顶价 <b>*</b></span><input type="number" min="1" inputMode="numeric" value={form.capPrice} onChange={(event) => update("capPrice", event.target.value)} placeholder="￥ 请输入" /></label>
              <label><span>竞拍时长 <b>*</b></span><input type="number" min="1" inputMode="numeric" value={form.duration} onChange={(event) => update("duration", event.target.value)} placeholder="分钟" /></label>
              <label>
                <span>自动延时 <b>*</b></span>
                <select value={form.autoExtend} onChange={(event) => update("autoExtend", event.target.value)} required>
                  <option value="">请选择</option>
                  <option value="10">10 秒</option>
                  <option value="20">20 秒</option>
                  <option value="30">30 秒</option>
                </select>
              </label>
            </div>
          </section>

          <section className="panel form-panel">
            <h2>其他设置</h2>
            <div className="form-grid three">
              <label>
                <span>运费设置 <b>*</b></span>
                <select value={form.shipping} onChange={(event) => {
                  const nextShipping = event.target.value as ProductForm["shipping"];
                  setForm((current) => ({
                    ...current,
                    shipping: nextShipping,
                    shippingFee: nextShipping === "包邮" ? "" : current.shippingFee
                  }));
                }} required>
                  <option value="">请选择运费设置</option>
                  <option value="包邮">包邮</option>
                  <option value="不包邮">不包邮</option>
                </select>
              </label>
              {form.shipping === "不包邮" && (
                <label><span>运费 <b>*</b></span><input value={form.shippingFee} onChange={(event) => update("shippingFee", event.target.value)} placeholder="￥ 请输入运费" /></label>
              )}
            </div>
          </section>
        </form>

        <aside className="panel preview-card sticky">
          <h2>直播间商品预览</h2>
          <div className="phone-preview">
            <img src={previewImage || defaultPreviewImage} alt="直播间商品预览" />
            <div>
              <Tag>即将开始</Tag>
              <h3>{form.title || "商品标题预览"}</h3>
              <span>起拍价</span>
              <strong className="red">{money(Number(form.startPrice) || 0)}</strong>
              <div className="split">
                <p>加价幅度 <b>{money(Number(form.increment) || 0)}</b></p>
                <p>封顶价 <b>{money(Number(form.capPrice) || 0)}</b></p>
              </div>
              <p className="shipping-preview">{shippingText}</p>
              <button onClick={() => onNotice("预览中的出价按钮仅展示，不会产生真实出价")}>出价</button>
            </div>
          </div>
          <p className="hint">以上为直播间展示效果预览，实际展示以直播间为准</p>
        </aside>
      </div>
    </>
  );
}
