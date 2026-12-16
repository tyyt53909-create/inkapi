/*
 * 站点品牌兜底配置（白标）
 * 推荐在控制台「网关设置 → 站点品牌」里修改（带实时预览，保存后刷新即生效）；
 * 后台对应字段留空时，才使用本文件的值。
 * 套餐、价格、模型与实时状态均自动读取网关后台（/api/public/pricing、/api/public/status、/api/public/faq）。
 */
window.SITE_BRAND = {
  // 站点名称（中 / 英）。对外商业运营请换成你自己的品牌名，“Flash Studio” 名称与闪电标识的使用规范见 TRADEMARK.md
  name: 'Flash Studio',
  nameEn: 'Flash Studio',

  // Logo：留空则使用内置闪电印章；也可填同目录图片，如 './img/logo.svg'
  logo: '',

  // 单一强调色（按钮高光、下划线、印章），建议低饱和暖色
  accent: '#8a682d',

  // 首屏标题与副标题（留空则使用默认文案）
  headline: '',
  headlineEn: '',
  subline: '',
  sublineEn: '',

  // 控制台入口（注册 / 登录 / 充值都在控制台内完成）
  consoleUrl: '/app',
  billingUrl: '/app/user/billing',

  // 联系方式（留空则不显示）
  contact: {
    email: '',
    telegram: '',
    wechat: '',
  },

  // 页脚 “Powered by Flash Studio (Apache-2.0 Core)” 来源署名（TRADEMARK.md 允许的客观署名写法）
  poweredBy: true,
};
