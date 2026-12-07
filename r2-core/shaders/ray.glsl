#version 450
#extension GL_EXT_samplerless_texture_functions : require
#include <config>
layout(std140,binding=0) uniform Inputs { vec4 values[64]; } frame;
layout(binding=14) uniform sampler tiles;
layout(set=1,binding=0) uniform texture2D history;
#if !R2_PICK && RENDER_TIER<3
layout(set=1,binding=1,r32f) uniform writeonly image2D outputDepth;
#endif
// 世界数据：每个 section 一项的循环目录、目录之上的均匀层次、存放附加块与压缩索引的区域池。
layout(binding=1) uniform utexture3D uSections;
layout(binding=2) uniform utexture3D uTree;
layout(std430,binding=3) readonly buffer Pool { uint words[]; };
uniform ivec3 uDirectoryOffset;
// 共享模型：模型头、四边形引用与记录、完整方块面表与面贴图数组、复杂模型图集。
layout(binding=4) uniform utexture2D uModels;
layout(binding=6) uniform utexture2D uQuadReferences;
layout(binding=7) uniform texture2D uQuadRecords;
layout(binding=5) uniform texture2D uFast;
layout(binding=8) uniform texture2D uAtlas;
layout(binding=12) uniform texture2D uAtlasNormals;
layout(binding=9) uniform texture2D uAtlasSpecular;
// 材质包的三套同布局贴图：颜色、labPBR 法线（_n）与高光（_s）。缺图时取默认值，原版灯块由资源合成器补自发光。
layout(binding=10) uniform texture2DArray uSurfaces;
layout(binding=13) uniform texture2DArray uSurfaceNormals;
layout(binding=11) uniform texture2DArray uSurfaceSpecular;
uniform vec3 uSize,uCamera,uRight,uUp,uForward;
uniform vec2 uViewport;
uniform float uSpan;
uniform bool uOrtho,uHasWorld;
const bool uPicking=R2_PICK!=0;
uniform vec2 uPickPixel;
vec3 firstNormal;
#if R2_PICK
// 正值保存对象槽位加一，负值保存静态模型编号，用于找回跨格面的方块。
int pickedOwner;
#endif
uniform int uDebug;
uniform bool uHierarchy,uFragments;
// 指向太阳的单位向量；太阳落到地平线下以后由反方向的月亮照明。
uniform vec3 uSun,uSunColor,uDirectLight,uSkyLight;
uniform bool uAutoSunColor;
// 四档绘制器各自编译，低档用预处理去掉整段代码，弱设备只需编译、执行自己那一档：
// 0 体素：每个非空格子都是纯色立方体，水与玻璃是透明纯色块；无阴影、无雾、无水面效果。
// 1 基础：完整的方块形状与贴图，水只是像玻璃一样的透明面；无阴影、无雾、无水面效果与反射、无 PBR。
// 2 光影：硬阴影、远景雾、水面波纹与反射、labPBR 材质；单帧预览的最高档。
// 3 累积：在光影之上加像素内抖动、软阴影与漫反射反弹，静止累积与拍照专用。
const int uPass=RENDER_TIER==3?1:0;
// xy 是采样子格中心相对像素中心的偏移，z 是子格宽度。累积时在子格内随机取样。
uniform vec3 uJitter;
uniform uint uFrame,uWaterGroup;
// 静止水源的模型编号；低档把无限海面画成一层与它同色的透明平面。
uniform uint uWater;
#if RENDER_TIER==0
// 体素档的每模型代表色：每个模型两项，线性颜色与不透明度、自发光强度。
layout(binding=15) uniform texture2D uVoxels;
#endif
// 远景雾在这个距离上接近不透明，遮住观察窗口的边界。
uniform float uFog;
#if RENDER_TIER==3
// 每格空气的消光系数。只计算相机到首个界面之间的单次散射。
uniform float uAirExtinction;
uniform bool uCloudShadows,uSolarHaze;
bool cameraInWater;
#endif
// 秒；宿主固定时间后累积同一个波面，动画时重开预览。
uniform float uTime;
// 海面独立于体素窗口；波纹使用世界坐标，窗口移动时相位不变。
uniform bool uOcean;
uniform float uOceanHeight;
uniform vec3 uWorldOrigin;
// 累积样本的漫反射反弹次数：实时累积为 1，拍照时更多。
#if R2_ONE_BOUNCE
const int uBounces=1;
#else
uniform int uBounces;
#endif
#if R2_COMPUTE
layout(local_size_x=8,local_size_y=4) in;
layout(set=2,binding=0,rgba32f) uniform writeonly image2D outputHDR;
layout(std430,set=2,binding=1) buffer RetryMask { uint retryMask[]; };
vec4 outColor;
vec4 pixelCoord;
#else
layout(location=0) out vec4 outColor;
#define pixelCoord gl_FragCoord
#endif
const uint MIXED=0xffffffffu;
const float EPS=0.00002;
// 附加块布局：128 字格子掩码、64 字小块标签、1 字片段表地址，随后是调色板。
const uint AUX_TAGS=128u,AUX_PARTS=192u,AUX_PALETTE=193u;
// eye 是当前射线的起点：主射线为相机，阴影与反弹射线为命中点；遍历与求交都只读它。
vec3 eye,ray,invRay;
// 合成结果：radiance 已含环境光与自发光，directSum 等待乘阴影射线的可见度，throughput 是剩余的透过率。
vec3 radiance,directSum,throughput;
// 两个代表表面：权重最大的受光面向光源发阴影射线；累积时，权重最大的任意面做一次漫反射反弹。
// 反弹面另记镜面部分的权重（透过率×菲涅耳）、着色法线与入射方向，累积时按两者的大小选择漫反射或镜面方向。
// bounceAmbient 是反弹面已经计入的常量环境光，反弹时用实际看到的亮度把它换掉。
vec3 shadePoint,shadeNormal,bouncePoint,bounceNormal,bounceAlbedo,bounceAmbient,bounceSpecular,bounceShading,bounceView;
float bounceRoughness;
bool captureBounce;
float shadeWeight,bounceWeight;
// 本像素的光照：光源方向与亮度（白天为太阳，夜间为月亮），以及来自天空的常量环境光。
vec3 lightDir,lightColor,ambient,sunlight;
// rayLength 是未归一化方向的长度，用于把屏幕上一个像素换算成表面上的足迹；反弹射线没有像素足迹。
float firstDepth,rayLength,primaryTravel;
// 主射线首个可见界面在相机前方多少格。后续光路会重置 firstDepth，因此在第一次遍历结束时单独保留。
float viewDepth;
bool primaryRay;
// 射线进入水体的位置，负数表示不在水中。
float waterFrom;
// 主射线第一次从上方落到水面的位置与当时的透过率，以及此前已经合成的部分；水面反射在这里分出一条射线。
vec3 mirrorPoint,mirrorWeight,mirrorRadiance,mirrorDirect;
bool mirrored;
// 树冠遮光：射线每穿过一格树叶的空隙就变暗一些，近似游戏里树叶逐格削弱天光；离开树冠后恢复。
float foliage;
int steps,faceTests;
bool touched;
uint seed,pixelSeed;
vec3 linearColor(vec3 c){return mix(c/12.92,pow((c+0.055)/1.055,vec3(2.4)),greaterThan(c,vec3(0.04045)));}
float brightest(vec3 v){return max(v.r,max(v.g,v.b));}
uint pcg(uint v){uint s=v*747796405u+2891336453u;uint w=((s>>((s>>28u)+4u))^s)*277803737u;return (w>>22u)^w;}
float random(){seed=pcg(seed);return float(seed)/4294967296.0;}
// 四维 Sobol 序列的前两维取首次漫反射方向，后两维取像素位置。
// 每个像素独立异或平移，各处的采样误差不会拼成同一幅图案。
vec4 pathSample;
vec4 samplePath(uint index,uint pixel){
 uvec4 bits=uvec4(pcg(pixel),pcg(pixel+1u),pcg(pixel+2u),pcg(pixel+3u));
 // 方向数按本原多项式递推，第三维从 1、3 开始，第四维从 1、3、1 开始。
 uvec4 v=uvec4(0x80000000u);
 uvec2 next=uvec2(0xc0000000u);
 uint last=0x20000000u;
 while(index!=0u){
  if((index&1u)!=0u)bits^=v;
  index>>=1u;
  uint z=v.z^(v.z>>2u)^next.x,w=v.w^(v.w>>3u)^next.y;
  v=uvec4(v.x>>1u,v.y^(v.y>>1u),next.x,next.y);
  next=uvec2(z,last);last=w;
 }
 return vec4(bits>>8u)/16777216.0;
}
// 以 d 为轴的锥内均匀方向；半径是锥角的正切。
vec3 coneDirection(vec3 d,float radius){
 vec3 t=normalize(cross(d,abs(d.y)<.99?vec3(0,1,0):vec3(1,0,0))),b=cross(d,t);
 float r=radius*sqrt(random()),a=6.2831853*random();
 return normalize(d+(t*cos(a)+b*sin(a))*r);
}
// 余弦加权的半球方向：漫反射表面的反弹按它取样，估计值就是 反照率×来向亮度。
vec3 cosineDirection(vec3 n,vec2 sampleUV){
 vec3 t=normalize(cross(n,abs(n.y)<.99?vec3(0,1,0):vec3(1,0,0))),b=cross(n,t);
 float r=sqrt(sampleUV.x),a=6.2831853*sampleUV.y;
 return normalize((t*cos(a)+b*sin(a))*r+n*sqrt(max(0.0,1.0-r*r)));
}
// 天空亮度：白天天顶深蓝、地平线浅；太阳接近地平线时，朝太阳一侧偏橙；夜间只剩暗蓝。
vec3 baseSkyRadiance(vec3 d){
 float day=smoothstep(-.15,.3,uSun.y),up=clamp(d.y,0.0,1.0);
 vec3 zenith=mix(vec3(.002,.003,.008),vec3(.08,.16,.34),day);
 vec3 horizon=mix(vec3(.006,.008,.014),vec3(.42,.55,.72),day);
 vec3 toward=normalize(vec3(uSun.x,0,uSun.z)+vec3(1e-4));
 float dusk=day*(1.0-smoothstep(0.0,.35,uSun.y))*pow(max(dot(d,toward),0.0),4.0)*(1.0-up)*(1.0-up);
 vec3 sky=mix(horizon,zenith,sqrt(up))+dusk*vec3(.6,.25,.08);
#if RENDER_TIER>=2
 // 以 Cinematic 预设的白天天空强度为参照，天空、环境光和反弹共用同一亮度。
 sky*=mix(1.0,1.5,day);
#endif
 return sky*uSkyLight;
}
#if RENDER_TIER==3
// 球面薄层里从地面到层顶的距离，以层厚为单位。近地平线的光程有限。
// 取 2 公里的等效气溶胶层与 6371 公里的地球半径；场景的竖直轴就是当地的地表法线。
float aerosolDepth(float zenithCosine){
 const float thickness=2.0/6371.0;
 // .12 是竖直穿过整层的光学厚度，决定单次散射的量级。
 return .12*(2.0+thickness)/(sqrt(zenithCosine*zenithCosine+thickness*(2.0+thickness))+zenithCosine);
}
#endif
// 逃逸的表面反弹和相机看见同一片天空，太阳圆盘的直射由阴影射线另算。
vec3 skyRadiance(vec3 d){
 vec3 sky=baseSkyRadiance(d);
#if RENDER_TIER==3
 if(uSolarHaze&&uSun.y>0.0){
  // 下半球背景延续地平线光程，由场景遮住地面；在水平线关闭辉光会留下硬边。
  float viewDepth=aerosolDepth(max(d.y,0.0)),sunDepth=aerosolDepth(uSun.y);
  // 按层高线性分配两条光路的消光，解析积分太阳到散射点、再到观察者的透射率。
  // 两光程接近时用中点极限，避免相近的指数相减。
  float delta=viewDepth-sunDepth;
  float transmission=abs(delta)<.01?exp(-.5*(viewDepth+sunDepth)):(exp(-sunDepth)-exp(-viewDepth))/delta;
  // HG 相函数描述粒子偏向前方的散射；着色器的太阳亮度以辐照度除以 π 为单位。
  const float g=.7;
  float phase=.25*(1.0-g*g)/pow(1.0+g*g-2.0*g*clamp(dot(d,uSun),-1.0,1.0),1.5);
  // 沿用场景的太阳色调与强度作为层顶光源，让天空辉光也服从同一套布光设置。
  sky+=lightColor*(phase*viewDepth*transmission);
 }
#endif
 return sky;
}
#if RENDER_TIER>=2
// 像素在水面上的两条射线微分包含距离和掠射拉伸；按每个波向过滤，而非只用距离选级。
// 被滤掉的斜率能量转入方差，远处仍有粗糙反射，却不会留下欠采样的波纹。
vec3 waveNormal(vec2 p,vec3 view,float distance,out float roughness){
 float pixel=uSpan/uViewport.y,scale=uOrtho?1.0:distance/rayLength;
 vec2 dx=scale*pixel*(uRight-view*uRight.y/view.y).xz,dy=scale*pixel*(uUp-view*uUp.y/view.y).xz;
 vec2 slope=vec2(0);float variance=.0003;
 for(int i=0;i<16;i++){
  float fi=float(i),angle=fi*2.399963+.37,frequency=.11*pow(1.43,fi),amplitude=.065*pow(.94,fi);
  vec2 d=normalize(vec2(cos(angle),sin(angle)*.8)),k=d*frequency;
  float footprint=dot(k,dx)*dot(k,dx)+dot(k,dy)*dot(k,dy),resolved=exp(-.125*footprint);
  float phase=dot(k,p)-sqrt(9.81*frequency)*uTime+fi*fi*1.7;
  slope+=d*(amplitude*resolved*cos(phase));
  variance+=.5*amplitude*amplitude*(1.0-resolved*resolved);
 }
 roughness=sqrt(variance);
 return normalize(vec3(-slope.x,1,-slope.y));
}
// 可见 GGX 微面采样把样本集中到朝向相机的微面，掠射时不用丢弃大量背面样本。
// 斜率均方根作为分布宽度；Smith 遮蔽在反射合成时补上，避免地平线积出亮边。
vec3 waterMicroNormal(vec3 n,vec3 view,float roughness){
 vec3 t=normalize(cross(vec3(0,0,1),n)),b=cross(n,t);
 vec3 v=normalize(vec3(dot(-view,t)*roughness,dot(-view,b)*roughness,max(dot(-view,n),.0001)));
 float lensq=dot(v.xy,v.xy);
 vec3 t1=lensq>0.0?vec3(-v.y,v.x,0)/sqrt(lensq):vec3(1,0,0),t2=cross(v,t1);
 float r=sqrt(random()),phi=6.2831853*random(),x=r*cos(phi),y=r*sin(phi),s=.5*(1.0+v.z);
 y=mix(sqrt(max(0.0,1.0-x*x)),y,s);
 vec3 h=x*t1+y*t2+sqrt(max(0.0,1.0-x*x-y*y))*v;
 h=normalize(vec3(roughness*h.xy,max(0.0,h.z)));
 return t*h.x+b*h.y+n*h.z;
}
// 可见微面采样已抵消入射遮蔽，只需保留反射方向的 Smith 可见度。
float waterMask(float cosine,float roughness){
 float c=max(cosine,0.0);
 return 2.0*c/(c+sqrt(roughness*roughness+(1.0-roughness*roughness)*c*c));
}
#endif
// 菲涅耳反射率（Schlick 近似）；水的正入射反射率约 2%，掠射时接近全反射。
float fresnel(float cosine,float f0){return f0+(1.0-f0)*pow(1.0-clamp(cosine,0.0,1.0),5.0);}
// 材质的菲涅耳；F0 为零表示材质包没有给出反射率，此时完全不反射。
// 粗糙表面的微面朝向各异，掠射时也不会接近全反射，上限随粗糙度降低。
vec3 fresnel3(float cosine,vec3 f0,float roughness){
 if(brightest(f0)<=0.0)return vec3(0);
 return f0+(max(vec3(1.0-roughness),f0)-f0)*pow(1.0-clamp(cosine,0.0,1.0),5.0);
}
// 每像素一次：光源取太阳或月亮，颜色随高度变化；环境光取天顶与地平线天空的平均，略微去色以免阴影过蓝。
void setupLight(){
 bool sunUp=uSun.y>=0.0;
 lightDir=sunUp?uSun:-uSun;
 float h=lightDir.y;
 #if RENDER_TIER>=2
 // Cinematic 预设的日出与正午色度；亮度沿用本渲染器的曝光尺度。
 vec3 daylight=mix(vec3(.726,.371,.146)*.9,vec3(1.0,.874,.653)*1.1,smoothstep(0.0,.75,h));
#else
 vec3 daylight=mix(vec3(1.0,.5,.22)*.9,vec3(1.0,.95,.88)*1.1,smoothstep(0.0,.45,h));
#endif
 // 固定颜色时只取预设的亮度，让日落照样变暗。太阳圆盘和它照亮的表面与雾共用光色。
 sunlight=uSunColor*(uAutoSunColor?daylight:vec3(dot(daylight,vec3(.2126,.7152,.0722))));
 lightColor=sunUp
  ?sunlight*smoothstep(0.0,.08,h)
  :vec3(.10,.12,.18)*smoothstep(0.0,.15,h);
 lightColor*=uDirectLight;
 vec3 sky=.5*(baseSkyRadiance(vec3(0,1,0))+baseSkyRadiance(normalize(vec3(0,.15,1))));
 ambient=mix(sky,vec3(dot(sky,vec3(.2126,.7152,.0722))),.35)*1.3+vec3(.004,.005,.008)*uSkyLight;
}
// 水每格的消光：红光衰减最快，深水因此偏蓝绿。散射比例决定水体自身透出的颜色。
const vec3 WATER_EXTINCTION=vec3(.28,.075,.05),WATER_SCATTER=vec3(.03,.22,.30);
// 把射线在水里走过的一段计入：透过率按距离指数衰减，损失的部分换成水体散射的光。
// 低档的水不吸收，只在界面上像玻璃一样透过。
void absorbWater(float t){
#if RENDER_TIER>=2
 if(waterFrom<0.0||t<=waterFrom)return;
 vec3 kept=exp(-WATER_EXTINCTION*(t-waterFrom));
 radiance+=throughput*(1.0-kept)*WATER_SCATTER*(ambient+lightColor*max(lightDir.y,0.0)*.5);
 throughput*=kept;waterFrom=t;
#endif
}
// 按轴取分量时不用 v[axis]：ANGLE 在 D3D 上会把动态下标翻译成可索引临时数组，很慢。
float pick(vec3 v,int axis){return axis==0?v.x:axis==1?v.y:v.z;}
vec2 across(vec3 v,int axis){return axis==0?v.yz:axis==1?v.zx:v.xy;}
// across 的逆：面内两个分量放回三维。
vec3 fromAcross(vec2 v,int axis){return axis==0?vec3(0,v):axis==1?vec3(v.y,0,v.x):vec3(v,0);}
vec3 axisNormal(int side){vec3 n=vec3(equal(ivec3(side/2),ivec3(0,1,2)));return side%2==0?-n:n;}
uvec4 model(uint id){return texelFetch(uModels,ivec2(int(id)%2048,int(id)/2048),0);}
vec4 table(texture2D source,int offset){return texelFetch(source,ivec2(offset%2048,offset/2048),0);}
uint worldWord(uint offset){return words[offset];}
// 一次命中的表面材质。geometric 是朝向射线来处的几何法线，normal 是法线贴图扰动后的着色法线；
// f0 为正入射反射率（金属为自身颜色），diffuse 为 0 表示金属没有漫反射；emission 是自发光强度。
struct Material{vec3 geometric,normal,f0;float occlusion,roughness,emission,diffuse;};
Material plainMaterial(vec3 normal){return Material(normal,normal,vec3(0),1.0,1.0,0.0,1.0);}
// labPBR 的数据贴图：法线 RG 为 DirectX 方向（X 向右、Y 向贴图下方），B 为环境光遮蔽；
// 高光 R 为光滑度，G 的 0–229 是线性 F0、230 以上是金属，A 的 0–254 是自发光、255 表示不发光。
// tangentS、tangentT 是贴图横向与纵向在世界里的方向。
Material decodeMaterial(vec3 geometric,vec3 tangentS,vec3 tangentT,vec4 normalTexel,vec4 specularTexel,vec3 albedo){
 vec2 xy=normalTexel.xy*2.0-1.0;
 vec3 normal=normalize(tangentS*xy.x+tangentT*xy.y+geometric*sqrt(max(0.0,1.0-dot(xy,xy))));
 float reflectance=specularTexel.g*255.0,glow=specularTexel.a*255.0;
 bool metal=reflectance>229.5;
 return Material(geometric,normal,metal?albedo:vec3(reflectance/255.0),normalTexel.b,
  (1.0-specularTexel.r)*(1.0-specularTexel.r),glow<254.5?glow/254.0:0.0,metal?0.0:1.0);
}
// 低档不读法线与反射率，只保留自发光，夜间灯块仍然亮着。
Material glowMaterial(vec3 normal,vec4 specularTexel){
 Material m=plainMaterial(normal);
 float glow=specularTexel.a*255.0;
 m.emission=glow<254.5?glow/254.0:0.0;
 return m;
}
// 自发光以线性颜色乘强度；满值为 1.6，配合夜间曝光仍保留灯块纹路。
const float EMISSION=1.6;
// 光源方向上的镜面高光（GGX 分布、Smith 遮蔽、Schlick 菲涅耳），已乘 N·L。F0 为零的表面没有镜面项。
vec3 specularLight(Material m,vec3 view,vec3 light){
 if(brightest(m.f0)<=0.0)return vec3(0);
 vec3 h=normalize(light-view);
 float nl=max(dot(m.normal,light),0.0),nv=max(dot(m.normal,-view),1e-3),nh=max(dot(m.normal,h),0.0);
 float a=max(m.roughness,.05),a2=a*a,k=a*.5;
 float d=a2/(3.14159265*pow(nh*nh*(a2-1.0)+1.0,2.0));
 float g=nl/(nl*(1.0-k)+k)*nv/(nv*(1.0-k)+k);
 vec3 f=m.f0+(1.0-m.f0)*pow(1.0-max(dot(h,-view),0.0),5.0);
 return d*g*f/(4.0*nv)*m.occlusion;
}
// 模型头的 w 是介质组，同组的玻璃或水之间不画接缝；调用方传入已读取的模型头，避免重复查表。
bool sameMedium(uint a,uint groupA,uint b,uint groupB){return a==b||(a!=0u&&b!=0u&&groupA!=0u&&groupA==groupB);}
void contribute(vec3 rgb,float alpha,float t,Material m,bool unlit,float surfaceSun){
 if(alpha<=0.0)return;
 absorbWater(t);
 if(!touched){touched=true;firstDepth=t+primaryTravel;firstNormal=m.geometric;}
 if(uPicking){throughput=vec3(0);return;}
 vec3 weight=throughput*(alpha*foliage);
 if(unlit){radiance+=weight*rgb;throughput*=1.0-alpha;return;}
 // 环境光直接计入；光源直射单独累计，最后乘阴影射线的可见度。几何上背光的面不受直射，法线贴图不能让它发亮。
 vec3 diffuse=weight*rgb*m.diffuse*m.occlusion;
 float lit=dot(m.geometric,lightDir)>0.0?surfaceSun:0.0;
 float direct=max(dot(m.normal,lightDir),0.0)*lit;
 vec3 specular=weight*fresnel3(dot(m.normal,-ray),m.f0,m.roughness)*m.occlusion;
 // 常量环境光按朝向打折：朝上的面看到整片天空，侧面和朝下的面有一半以上被地面与周围遮住。
 // 累积反弹会把它换成实际看到的亮度，这里只让预览的明暗接近收敛后的画面。
 // 石材在斜视时也会反射环境光，强度由贴图给出的反射率和粗糙度决定。
 vec3 sky=(diffuse+specular)*ambient*(.7+.3*m.normal.y);
 radiance+=sky+weight*rgb*m.emission*EMISSION;
 directSum+=(diffuse*direct+weight*specularLight(m,ray,lightDir)*lit)*lightColor;
 float w=brightest(weight);
 if(lit>0.0&&w>shadeWeight){shadeWeight=w;shadePoint=eye+ray*t;shadeNormal=m.geometric;}
 // 反射和折射仍累加亮度，但要保留待处理的反弹面，不能覆盖它。
 if(captureBounce&&w>bounceWeight){
  bounceWeight=w;bouncePoint=eye+ray*t;bounceNormal=m.geometric;bounceAlbedo=diffuse;bounceAmbient=sky;
  bounceSpecular=specular;bounceShading=m.normal;bounceView=ray;bounceRoughness=m.roughness;
 }
 throughput*=1.0-alpha;
}
// 方块面贴图：每级 mip 内取最近纹素，保持与游戏一致的像素硬边，级间线性混合避免闪烁。
// 斜看时沿足迹长轴取至多 4 个点平均，代替硬件各向异性过滤（后者在 D3D 上总带双线性模糊）。
// lod 返回所用的 mip 级，法线与高光贴图按同一级取样。
float surfaceFootprint(vec2 gx,vec2 gy,out vec2 major,out int taps){
 bool alongX=dot(gx,gx)>=dot(gy,gy);
 major=alongX?gx:gy;vec2 minor=alongX?gy:gx;
 float side=float(textureSize(uSurfaces,0).x/2);
 float majorTexels=length(major)*side,minorTexels=length(minor)*side;
 taps=int(clamp(ceil(majorTexels/max(minorTexels,1e-6)),1.0,4.0));
 return log2(max(max(minorTexels,majorTexels/float(taps)),1e-6));
}
// 每层放四张方块面贴图，与上传时的 2×2 排列一致。
vec4 sampleTile(texture2DArray image,vec3 p,float lod){
 int layer=int(p.z);vec2 tile=vec2(layer&1,(layer>>1)&1);
 return textureLod(sampler2DArray(image,tiles),vec3((fract(p.xy)+tile)*.5,layer>>2),lod);
}
vec4 surfaceTexel(vec2 tile,float layer,vec2 major,int taps,float lod){
 vec4 sum=vec4(0);
 for(int i=0;i<4;i++){
  if(i>=taps)break;
  sum+=sampleTile(uSurfaces,vec3(tile+major*((float(i)+.5)/float(taps)-.5),layer),lod);
 }
 return sum/float(taps);
}
#if RENDER_TIER>=2
// labPBR 高度 255 在表面，0 在四分之一格深处。在面内沿视线前进，找到第一个被砖面挡住的位置。
// 深度以完整高度量程为单位；短步长让窄砖沿仍有机会挡住后面的砖缝。
float reliefIntersection(vec2 tile,float layer,float lod,vec2 travel,float surfaceDepth){
 float depth=0.0,gap=surfaceDepth;
 const int steps=RENDER_TIER==3?24:8;
 for(int i=0;i<steps;i++){
  float advance=min(gap,1.0/float(steps));
  float next=depth+advance;
  float nextGap=1.0-sampleTile(uSurfaceNormals,vec3(tile+travel*next,layer),lod).a-next;
  if(nextGap<=0.0)return depth+advance*(gap/(gap-nextGap));
  depth=next;gap=nextGap;
 }
 return depth;
}
#if RENDER_TIER==3
// 从凹处向太阳走到方块表面，遇到更高的纹素便挡住直射光。
float reliefSun(vec2 tile,float layer,float lod,vec2 travel,float depth){
 for(int i=1;i<=6;i++){
  float rise=depth*float(i)/6.0;
  float blocker=1.0-sampleTile(uSurfaceNormals,vec3(tile+travel*rise,layer),lod).a;
  if(blocker+1.5/255.0<depth-rise)return 0.0;
 }
 return 1.0;
}
#endif
#endif
// 完整方块只需面方向与命中位置，不访问模型表面。透明度仍只在介质边界累计。
// 面表每面 4 项：贴图空间原点与 u 方向、v 方向与层号（负数为纯色）与标志、线性色调与不透明度系数、代表色。
// cutout 为真时按 alpha 裁切：透明处不留下任何颜色，射线继续前进。
bool cubeSurface(uint fastOffset,int side,float t,bool cutout){
 int offset=int(fastOffset)+side*4;
 vec4 f0=table(uFast,offset),f1=table(uFast,offset+1),f2=table(uFast,offset+2);
 vec3 normal=axisNormal(side);
 if(dot(normal,ray)>0.0)normal=-normal;
 vec3 color;float alpha,surfaceSun=1.0;Material m;
 if(f1.z<0.0){
  vec4 flatColor=table(uFast,offset+3);color=linearColor(flatColor.rgb);alpha=flatColor.a;m=plainMaterial(normal);
  contribute(color,alpha,t,m,false,1.0);return true;
 }else{
  int axis=side/2;
  vec2 uv=across(fract(eye+ray*t),axis);
  vec2 tile=f0.xy+f0.zw*uv.x+f1.xy*uv.y;
  // 射线微分：相邻像素的射线在这个面上相距多远，决定 mip 级与长轴方向。
  vec4 texel,normalTexel;float lod;
  if(primaryRay){
   float pixel=uSpan/uViewport.y,scale=uOrtho?1.0:(t+primaryTravel)/rayLength,facing=pick(ray,axis);
   vec3 dx=scale*pixel*(uRight-ray*pick(uRight,axis)/facing),dy=scale*pixel*(uUp-ray*pick(uUp,axis)/facing);
   vec2 sx=across(dx,axis),sy=across(dy,axis);
   vec2 major;int taps;
   lod=surfaceFootprint(f0.zw*sx.x+f1.xy*sx.y,f0.zw*sy.x+f1.xy*sy.y,major,taps);
#if RENDER_TIER>=2
   normalTexel=sampleTile(uSurfaceNormals,vec3(tile,f1.z),lod);
   // major 是一个屏幕像素沿贴图跨度最大的采样方向。砖块仍占足够像素时，远墙也能看见砖缝。
   // 一张贴图在这个方向由约 24 像素缩到 8 像素时淡出起伏，极斜的视角另行淡出以免步进闪烁。
   float relief=.25*(1.0-smoothstep(1.0/24.0,1.0/8.0,length(major)))*smoothstep(.035,.18,abs(facing));
   if(relief>0.0&&normalTexel.a<1.0&&!cutout&&f1.w==0.0&&f2.w==1.0){
    vec2 inPlane=across(ray,axis);
    vec2 travel=(f0.zw*inPlane.x+f1.xy*inPlane.y)*(relief/abs(facing));
    float depth=reliefIntersection(tile,f1.z,lod,travel,1.0-normalTexel.a);
    tile+=travel*depth;
    normalTexel=sampleTile(uSurfaceNormals,vec3(tile,f1.z),lod);
#if RENDER_TIER==3
    float sunFacing=dot(normal,lightDir);
    if(sunFacing>0.0){
     vec2 alongLight=across(lightDir,axis);
     vec2 towardSun=(f0.zw*alongLight.x+f1.xy*alongLight.y)*(relief/max(.1,sunFacing));
     surfaceSun=reliefSun(tile,f1.z,lod,towardSun,min(depth,1.0-normalTexel.a));
    }
#endif
   }
#endif
   texel=surfaceTexel(tile,f1.z,major,taps,lod);
  }else{
   // 次级射线没有像素足迹，按距离粗略选级：原版 16 像素的贴图在 4 格外开始缩小。
   float side=float(textureSize(uSurfaces,0).x/2);
   lod=clamp(log2(t*.25*side/16.0),0.0,log2(side));
   texel=sampleTile(uSurfaces,vec3(tile,f1.z),lod);
#if RENDER_TIER>=2
   normalTexel=sampleTile(uSurfaceNormals,vec3(tile,f1.z),lod);
#endif
  }
  if(cutout&&texel.a<0.5)return false;
  color=texel.rgb/max(texel.a,1e-4)*f2.rgb;
  alpha=cutout?1.0:mod(f1.w,2.0)==1.0?texel.a*f2.w:table(uFast,offset+3).a;
#if RENDER_TIER>=2
  // 贴图坐标对面内坐标的导数是 [f0.zw f1.xy]，取逆得到贴图横纵两个方向在面内的走向。
  float det=f0.z*f1.y-f1.x*f0.w;
  vec3 tangentS=normalize(fromAcross(vec2(f1.y,-f0.w)/det,axis)),tangentT=normalize(fromAcross(vec2(-f1.x,f0.z)/det,axis));
  m=decodeMaterial(normal,tangentS,tangentT,
   normalTexel,sampleTile(uSurfaceSpecular,vec3(tile,f1.z),lod),color);
#else
  m=glowMaterial(normal,sampleTile(uSurfaceSpecular,vec3(tile,f1.z),lod));
#endif
 }
 contribute(color,alpha,t,m,f1.z>=0.0&&f1.w>=2.0,surfaceSun);
 return true;
}
// 介质边界上的面：体素档画模型代表色的纯色面，其余各档按完整方块面表着色。
bool boundarySurface(uint id,uvec4 description,int side,float t,bool cutout){
#if RENDER_TIER==0
 // 完整方块每面用资源包的代表色（已含色调；草方块顶面绿、侧面土色），复杂模型整体用平均色。
 int at=int(id)*2;
 vec4 color=table(uVoxels,at);
 if(description.x==1u||description.x==3u){
  int face=int(description.y)+side*4;
  color=vec4(linearColor(table(uFast,face+3).rgb),color.a);
 }
 vec3 normal=axisNormal(side);
 if(dot(normal,ray)>0.0)normal=-normal;
 Material m=plainMaterial(normal);m.emission=table(uVoxels,at+1).x;
 contribute(color.rgb,color.a,t,m,false,1.0);return true;
#else
 return cubeSurface(description.y,side,t,cutout);
#endif
}
struct Hit{float t;vec3 color;float alpha;Material material;bool unlit;
#if R2_PICK
int owner;
#endif
};
#include <objects>
vec3 octahedralNormal(uint packed){
 vec2 e=unpackSnorm2x16(packed);vec3 n=vec3(e,1.0-abs(e.x)-abs(e.y));float t=max(-n.z,0.0);
 n.xy-=t*vec2(n.x>=0.0?1.0:-1.0,n.y>=0.0?1.0:-1.0);return normalize(n);
}
#if !R2_CUBE_PASS
// 每个面先只读一条引用求平面交点；交点不在本格射线区间内的面无需读取记录。
// alpha 裁切失败的面不阻挡后方更远的命中。
void intersectModel(uint id,ivec3 cell,float begin,float end,inout Hit hit){
 if(id>=0x40000000u){
  if(id>=0x80000000u)intersectObject(id&0x7fffffffu,begin,end,hit);
  else intersectTriangle(id&0x3fffffffu,cell,begin,end,hit);
  return;
 }
 uvec4 description=model(id);if(description.x!=2u)return;
 vec3 origin=eye-vec3(cell);
 for(uint i=0u;i<description.z;i++){
  faceTests++;
  int index=int(description.y+i);
  uvec4 reference=texelFetch(uQuadReferences,ivec2(index%2048,index/2048),0);
  vec3 normal=octahedralNormal(reference.x);float facing=dot(normal,ray);
  if(abs(facing)<1e-8||(reference.w==0u&&facing>=0.0))continue;
  float t=(uintBitsToFloat(reference.y)-dot(normal,origin))/facing;
  if(t<begin||t>end+EPS||t>=hit.t)continue;
  int offset=int(reference.z)*7;
  vec3 p=origin+ray*t;
  vec4 U=table(uQuadRecords,offset),V=table(uQuadRecords,offset+1);
  float u=dot(U.xyz,p)+U.w,v=dot(V.xyz,p)+V.w;
  if(u<0.0||u>1.0||v<0.0||v>1.0)continue;
  vec4 a=table(uQuadRecords,offset+2),b=table(uQuadRecords,offset+3),region=table(uQuadRecords,offset+4),tint=table(uQuadRecords,offset+5);
  vec2 uv=a.xy+u*a.zw+v*b.xy;
  vec2 atlasSize=vec2(textureSize(uAtlas,0));
  ivec2 pixel=ivec2((region.xy+clamp(uv,vec2(0),vec2(.999999))*region.zw)*atlasSize);
  vec4 texel=texelFetch(uAtlas,pixel,0);float alpha=texel.a*tint.w;
  if(int(b.z)==1&&alpha<.1)continue;
  if(int(b.z)!=2)alpha=1.0;
  if(alpha<=0.0)continue;
  vec3 geometric=table(uQuadRecords,offset+6).xyz;
  if(dot(geometric,ray)>0.0)geometric=-geometric;
  #if R2_PICK
  hit.owner=-int(id);
#endif
  hit.t=t;hit.color=linearColor(texel.rgb)*tint.rgb;hit.alpha=alpha;hit.unlit=b.w>=2.0;
#if RENDER_TIER>=2
  // 平面上沿参数 u、v 前进的方向（与 U、V 互为对偶），再按贴图坐标对 (u,v) 的导数 [a.zw b.xy] 取逆，得到贴图横纵方向。
  vec3 alongU=cross(V.xyz,normal)/dot(U.xyz,cross(V.xyz,normal)),alongV=cross(normal,U.xyz)/dot(V.xyz,cross(normal,U.xyz));
  float det=a.z*b.y-b.x*a.w;
  vec3 tangentS=normalize((alongU*b.y-alongV*a.w)/det),tangentT=normalize((alongV*a.z-alongU*b.x)/det);
  hit.material=decodeMaterial(geometric,tangentS,tangentT,texelFetch(uAtlasNormals,pixel,0),texelFetch(uAtlasSpecular,pixel,0),hit.color);
#else
  hit.material=glowMaterial(geometric,texelFetch(uAtlasSpecular,pixel,0));
#endif
 }
}
#endif
// 求射线离开轴对齐节点的时间；落在边界上的轴按整数跳到下一格，避免掠射时反复停在同一格。
float leaveNode(ivec3 lowerCell,int width,out int side,out ivec3 nextCell){
 vec3 lower=max(vec3(lowerCell),vec3(0)),upper=min(vec3(lowerCell+width),uSize);
 vec3 distance=(mix(lower,upper,greaterThan(ray,vec3(0)))-eye)*invRay;
 distance=mix(distance,vec3(1e30),lessThan(abs(ray),vec3(1e-8)));
 int axis=distance.x<=distance.y&&distance.x<=distance.z?0:distance.y<=distance.z?1:2;
 float next=min(distance.x,min(distance.y,distance.z));
 side=axis*2+(pick(ray,axis)>0.0?1:0);
 ivec3 lo=ivec3(lower),hi=ivec3(upper);
 ivec3 inside=clamp(ivec3(floor(eye+ray*next)),lo,hi-1);
 ivec3 stepped=ivec3(ray.x>0.0?hi.x:lo.x-1,ray.y>0.0?hi.y:lo.y-1,ray.z>0.0?hi.z:lo.z-1);
 bvec3 crossing=equal(distance,vec3(next));
 nextCell=ivec3(crossing.x?stepped.x:inside.x,crossing.y?stepped.y:inside.y,crossing.z?stepped.z:inside.z);
 return next;
}
uint localIndex(ivec3 p){return uint((p.x*16+p.z)*16+p.y);}
bool maskBit(uvec2 mask,int bit){return (((bit<32?mask.x:mask.y)>>uint(bit&31))&1u)!=0u;}
// 射线状态：缓存当前 section 的目录项与当前小块的格子掩码，同一 section 内移动不再读目录。
ivec3 cachedSection;
uvec4 section;
uint partsBase;
int cachedBrick;
uvec2 cellMask;
uint brickTag;
// [Contract] 1) 必须保持单出口 return（多出口 + out 参数会触发 D3D 校验错误）; 2) #if !R2_COMPUTE 省去计算着色器寄存器压力; 3) 须与 region-directory.ts/prepare.ts 7 字目录布局同步。
// 找出包含 cell 的最大均匀节点；返回节点内容，level 为节点边长的 log2。
// 有方块的格子返回 cellLevel=true，并给出片段列表地址。
// 保留统一返回：多个提前返回与 out 参数的组合会触发 D3D 编译校验错误及重试。
uint locate(ivec3 cell,out int level,out bool cellLevel,out uint parts){
 level=0;cellLevel=false;parts=0u;
 ivec3 directory=(cell+uDirectoryOffset)>>4;
 // WebGPU 光影和累积直接重读目录和掩码，减少每条射线跨迭代保留的状态。
#if !R2_COMPUTE
 if(cell>>4!=cachedSection)
#endif
 {
  cachedSection=cell>>4;cachedBrick=-1;
  section=texelFetch(uSections,directory&ivec3(255,31,255),0);
  partsBase=section.x!=0u&&uFragments?worldWord(section.x+AUX_PARTS):0u;
 }
 uint result=0u;
 if(section.x==0u){
  result=section.y;
  if(uHierarchy){
   // 均匀 section 向上查目录层次，直到父节点不再均匀。
   level=4;
   for(int l=1;l<=8;l++){if(texelFetch(uTree,(directory&ivec3(255,31,255))>>l,l).r!=section.y)break;level=l+4;}
  }
 }else{
  ivec3 local=cell&15;
  int brick=((local.x>>2)*4+(local.z>>2))*4+(local.y>>2);
  if(maskBit(section.zw,brick)){
#if !R2_COMPUTE
   if(brick!=cachedBrick)
#endif
   {
    cachedBrick=brick;
    uint at=section.x+uint(brick*2);
    cellMask=uvec2(worldWord(at),worldWord(at+1u));
    brickTag=worldWord(section.x+AUX_TAGS+uint(brick));
   }
   if(brickTag!=MIXED){level=uHierarchy?2:0;result=brickTag;}
   else if(maskBit(cellMask,((local.x&3)*4+(local.z&3))*4+(local.y&3))){
    cellLevel=true;
    uint index=localIndex(local),bits=section.y>>27,palette=0u;
    if(bits!=0u){uint per=32u/bits;palette=(worldWord((section.y&0x7ffffffu)+index/per)>>((index%per)*bits))&((1u<<bits)-1u);}
    if(partsBase!=0u)parts=worldWord(partsBase+index);
    result=worldWord(section.x+AUX_PALETTE+palette);
   }
  }else{level=uHierarchy?2:0;}
 }
 return result;
}
#if R2_CUBE_PASS
// 第一遍只处理立方体。主射线或阴影射线遇到精细几何时，整个像素交给第二遍重画。
bool needsFullModel=false;
#else
void intersectCell(uint current,bool hasModel,uint parts,ivec3 cell,float begin,float end,inout Hit hit){
 // 本体类型在遍历时已经读出；空气和普通立方体无需再查一次模型表。
 if(hasModel)intersectModel(current,cell,begin,end,hit);
 if(parts!=0u){
  uint count=worldWord(parts);
  for(uint j=0u;j<count;j++)intersectModel(worldWord(parts+1u+j),cell,begin,end,hit);
 }
}
#endif
// 平行于窗口边界的射线单独处理，避免 0×无穷产生 NaN。
void windowInterval(out vec3 entry,out vec3 leave){
 bvec3 parallel=lessThan(abs(ray),vec3(1e-8));
 vec3 nearSide=(vec3(0)-eye)*invRay,farSide=(uSize-eye)*invRay;
 entry=min(nearSide,farSide);leave=max(nearSide,farSide);
 bvec3 within=bvec3(vec3(greaterThanEqual(eye,vec3(0)))*vec3(lessThan(eye,uSize)));
 entry=mix(entry,mix(vec3(1e30),vec3(-1e30),within),parallel);
 leave=mix(leave,vec3(1e30),parallel);
}
#if RENDER_TIER==3
// Y=0 以下密度不变，向上到 256 格线性降为零，竖直光学厚度仍等于 128 格均匀雾。
// 世界底部不是空气边界；只有实际海面截断薄雾，避免低机位向下看时突然露出背景色。
const float AIR_TOP=256.0;
vec2 airInterval(float localY,float dy,float limit){
 float floorY=uOcean?uOceanHeight:-1e30;
 float topY=AIR_TOP-uWorldOrigin.y;
 if(floorY>=topY)return vec2(0);
 if(abs(dy)<1e-8)return vec2(0,localY>=floorY&&localY<topY?limit:0.0);
 vec2 ends=(vec2(floorY,topY)-localY)/dy;
 return clamp(vec2(min(ends.x,ends.y),max(ends.x,ends.y)),0.0,limit);
}

float airOpticalDepth(float localY,float dy,vec2 interval){
 // 在线性密度段用梯形积分，跨过 Y=0 时单独计入均匀段；水平和短光路不做相近数相减。
 float startY=localY+uWorldOrigin.y+dy*interval.x,length=interval.y-interval.x;
 float below=dy==0.0?(startY<0.0?length:0.0):clamp(-startY/dy,0.0,length);
 if(dy<0.0)below=length-below;
 float above=length-below;
 float firstY=startY+dy*(dy>0.0?below:0.0),lastY=firstY+dy*above;
 float densitySum=clamp(1.0-firstY/AIR_TOP,0.0,1.0)+clamp(1.0-lastY/AIR_TOP,0.0,1.0);
 return uAirExtinction*(below+.5*densitySum*above);
}

// 将受光点沿日月方向投到世界高度 160 的云层。每个 16×16 格的方块取同一遮光量，
// 再用间隔 80 格的噪声控制云团大小。云层固定在世界坐标中。
float cloudTransmission(vec3 point,vec3 direction){
 float height=160.0-point.y;
 if(height<=0.0||direction.y<=0.0)return 1.0;
 vec2 projected=point.xz+direction.xz*(height/direction.y);
 vec2 grid=(floor(projected/16.0)+.5)/5.0;
 ivec2 cell=ivec2(floor(grid));
 uint key=uint(cell.x)*1973u+uint(cell.y)*9277u+1u;
 vec2 f=smoothstep(vec2(0),vec2(1),fract(grid));
 vec4 corners=vec4(pcg(key),pcg(key+1973u),pcg(key+9277u),pcg(key+11250u))/4294967296.0;
 float density=mix(mix(corners.x,corners.y,f.x),mix(corners.z,corners.w,f.x),f.y);
 return mix(1.0,.10,smoothstep(.50,.56,density));
}
#endif
#if RENDER_TIER>=2
// 阴影射线：从命中点走向光源，只关心沿途透过了多少光，不着色。
// 不透明立方体与镂空面的实心处完全遮挡；玻璃按代表色过滤，染色玻璃因此投下彩色影子；水按走过的距离吸收。
// 射线离开观察窗口即视为照到光源，窗口外的地形不投影。
float alphaAt(uint fastOffset,int side,float t){
 int offset=int(fastOffset)+side*4;
 vec4 f0=table(uFast,offset),f1=table(uFast,offset+1);
 vec2 uv=across(fract(eye+ray*t),side/2);
 return sampleTile(uSurfaces,vec3(f0.xy+f0.zw*uv.x+f1.xy*uv.y,f1.z),0.0).a;
}
// [Contract] 必须保持全 WGSL 单调用点（由 webgpu-compile.test.mjs 守门，防驱动内联膨胀）。
vec3 sunVisibility(vec3 origin,vec3 direction){
 eye=origin;ray=direction;invRay=vec3(1)/ray;
 cachedSection=ivec3(-1);cachedBrick=-1;
 vec3 far=(mix(vec3(0),uSize,greaterThan(ray,vec3(0)))-eye)*invRay;
 far=mix(far,vec3(1e30),lessThan(abs(ray),vec3(1e-8)));
 float last=min(far.x,min(far.y,far.z)),t=0.0,waterStart=0.0;
 vec3 light=vec3(1);
 ivec3 cell=ivec3(floor(eye));int side=0;uint previous=0u;bool inWater=false;
#if RENDER_TIER==3
 // 雾层也覆盖远景窗口以外。那里的样本朝向太阳时，射线仍可能重新进入已加载的地形。
 if(any(lessThan(eye,vec3(0)))||any(greaterThanEqual(eye,uSize))){
  vec3 entry,leave;windowInterval(entry,leave);
  t=max(0.0,max(entry.x,max(entry.y,entry.z)));
  if(t<last){
   cell=clamp(ivec3(floor(eye+ray*(t+EPS))),ivec3(0),ivec3(uSize)-1);
   int axis=entry.x>=entry.y&&entry.x>=entry.z?0:entry.y>=entry.z?1:2;
   side=axis*2+(pick(ray,axis)<0.0?1:0);
  }
 }
#endif
 for(int iteration=0;iteration<1024;iteration++){
  if(t>=last-EPS||any(lessThan(cell,ivec3(0)))||any(greaterThanEqual(cell,ivec3(uSize))))break;
  int level;bool cellLevel;uint parts;
  uint current=locate(cell,level,cellLevel,parts);
  int width=1<<level;
  ivec3 lower=((cell+uDirectoryOffset)&ivec3(~(width-1)))-uDirectoryOffset;
  int exitSide;ivec3 nextCell;float end=min(last,leaveNode(lower,width,exitSide,nextCell));
  uvec4 description=current==0u?uvec4(0):model(current);
  bool water=description.x==1u&&description.w==uWaterGroup;
  if(inWater&&!water){light*=exp(-WATER_EXTINCTION*(t-waterStart));inWater=false;}
  if(water&&!inWater){inWater=true;waterStart=t;}
  if(current!=0u||parts!=0u){
   if(description.x==1u&&current!=previous&&!water){
    int face=int(description.y)+side*4;
    if(mod(table(uFast,face+1).w,2.0)!=1.0)return vec3(0);
    vec4 tint=table(uFast,face+3);
    light*=mix(vec3(1),linearColor(tint.rgb),tint.a);
   }
   if(description.x==3u&&t>0.0&&alphaAt(description.y,side,t)>=0.5)return vec3(0);
   if(cellLevel){
#if R2_CUBE_PASS
    if(description.x==2u||parts!=0u){
     needsFullModel=true;
     return vec3(0);
    }
#else
    Hit hit;hit.t=end+1.0;hit.alpha=0.0;
    intersectCell(current,description.x==2u,parts,cell,max(t,1e-3),end,hit);
    if(hit.alpha>=.99)return vec3(0);
    light*=mix(vec3(1),hit.color,hit.alpha);
#endif
   }
   if(brightest(light)<0.02)return vec3(0);
  }
  previous=current;t=end;cell=nextCell;side=exitSide^1;
 }
#if RENDER_TIER==3
 if(uCloudShadows)light*=cloudTransmission(origin+uWorldOrigin,direction);
 if(uAirExtinction>0.0){
  vec2 air=airInterval(origin.y,direction.y,1e30);
  light*=exp(-airOpticalDepth(origin.y,direction.y,air));
 }
#endif
 return light;
}
#endif
// [Contract] 必须保持全 WGSL 单调用点（由 webgpu-compile.test.mjs 守门，防驱动内联膨胀）；距离相对原像平面以保拾取/雾一致。
// 沿当前射线走完窗口；高空起点先靠近入口，避免大距离浮点误差使格子边界漏面。
// limit 让主射线停在解析水面；submerged 让窗口内外的路程都按海水吸收。
// 主射线保留靠近前的距离，拾取、雾与透视纹理足迹仍相对原来的像平面。
bool march(float limit,bool submerged){
 float traveled=0.0;
 invRay=vec3(1)/ray;
 vec3 entry,leave;windowInterval(entry,leave);
 float first=max(entry.x,max(entry.y,entry.z)),last=min(limit,min(leave.x,min(leave.y,leave.z)));
 if(first>1.0&&first<last){
  float travel=first-1.0;eye+=ray*travel;traveled=travel;limit-=travel;
  if(primaryRay)primaryTravel+=travel;
  windowInterval(entry,leave);
  first=max(entry.x,max(entry.y,entry.z));last=min(limit,min(leave.x,min(leave.y,leave.z)));
 }
 float t=max(.01,first);int axis=entry.x>=entry.y&&entry.x>=entry.z?0:entry.y>=entry.z?1:2;
 int side=axis*2+(pick(ray,axis)<0.0?1:0);
 radiance=vec3(0);directSum=vec3(0);throughput=vec3(1);shadeWeight=0.0;bounceWeight=0.0;
 foliage=1.0;touched=false;firstDepth=0.0;waterFrom=submerged?0.0:-1.0;mirrored=false;
 cachedSection=ivec3(-1);cachedBrick=-1;
 if(submerged){waterFrom=0.0;absorbWater(traveled);waterFrom=0.0;}
 if(!uHasWorld){if(submerged)absorbWater(limit);return true;}
 float afterHit=.01;uint previous=0u;uvec4 previousModel=uvec4(0);bool entering=true,inside=first<.01;bool finished=t>=last;
 ivec3 cell=clamp(ivec3(floor(eye+ray*(t+EPS))),ivec3(0),ivec3(uSize)-1);
 for(int iteration=0;iteration<2048;iteration++){
  if(finished)break;
  steps++;
  if(any(lessThan(cell,ivec3(0)))||any(greaterThanEqual(cell,ivec3(uSize)))){finished=true;break;}
  int level;bool cellLevel;uint parts;
  uint current=locate(cell,level,cellLevel,parts);
  // 跨过整块空域说明已经离开树冠。
  if(current==0u&&level>=2)foliage=1.0;
  int width=1<<level;
  ivec3 lower=((cell+uDirectoryOffset)&ivec3(~(width-1)))-uDirectoryOffset;
  uvec4 description=current==0u?uvec4(0):model(current);
#if RENDER_TIER==0
  // 体素档把每个非空格子都当作完整立方体的介质，不再区分模型形状。
  bool cutout=false;uint cutoutFaces=0u,medium=current;
#else
  // 镂空立方体（树叶、格栅）对介质规则而言等同空气，只在进入时测本格的入射面，相邻同类之间的面也可见。
  bool cutout=description.x==3u;uint cutoutFaces=description.y;
  uint medium=description.x==1u?current:0u;
#endif
#if RENDER_TIER==3
  // 体素水独立于解析海面。在水内起步时，首个界面以前没有空气。
  if(primaryRay&&inside&&entering&&medium!=0u&&description.w==uWaterGroup)cameraInWater=true;
#endif
  int exitSide;ivec3 nextCell;float end=min(last,leaveNode(lower,width,exitSide,nextCell));
  // WebGPU 保留直接分支。D3D12 上的逐格事件循环在大画面连续累积时会触发设备超时。
  if(entering){
   // 水只在进出两个界面着色，界面之间按走过的距离吸收。
   bool water=medium!=0u&&description.w==uWaterGroup;
   if(!inside&&!sameMedium(previous,previousModel.w,medium,description.w)){
    if(previous!=0u){absorbWater(t);boundarySurface(previous,previousModel,side^1,t,false);}
    if(!water&&!submerged)waterFrom=-1.0;
#if RENDER_TIER>=2
    if(water&&primaryRay&&!mirrored&&side==3){mirrored=true;mirrorPoint=eye+ray*t;mirrorWeight=throughput;mirrorRadiance=radiance;mirrorDirect=directSum;}
#endif
    if(brightest(throughput)>0.001&&medium!=0u)boundarySurface(medium,description,side,t,false);
   }
   if(water&&waterFrom<0.0)waterFrom=t;
#if RENDER_TIER>0
   bool gap=cutout&&!inside&&brightest(throughput)>0.001&&!cubeSurface(cutoutFaces,side,t,true);
#endif
#if RENDER_TIER>=2
   if(gap)foliage*=0.6;
#endif
   inside=false;previous=medium;previousModel=description;entering=false;
  }
  if(brightest(throughput)<=.001){finished=true;break;}
#if R2_CUBE_PASS
  // 片段表非空就有候选面。第一遍无需读取整张表，也无需继续追踪这条射线。
  if(cellLevel&&(description.x==2u||parts!=0u)){
   needsFullModel=true;
   break;
  }
#elif RENDER_TIER>0
  Hit hit;hit.t=end+1.0;hit.alpha=0.0;
  if(cellLevel)intersectCell(current,description.x==2u,parts,cell,max(t,afterHit),end,hit);
  if(hit.alpha>0.0){
#if R2_PICK
    if(!touched)pickedOwner=hit.owner;
#endif
    contribute(hit.color,hit.alpha,hit.t,hit.material,hit.unlit,1.0);
    if(brightest(throughput)<=.001){finished=true;break;}
    // At long distances EPS may round away. Always exclude this transparent face on the next query.
    afterHit=max(hit.t+EPS,uintBitsToFloat(floatBitsToUint(hit.t)+1u));
    t=afterHit;if(t<end-EPS)continue;
  }
#endif
  t=end;cell=nextCell;side=exitSide^1;entering=true;
  if(t>=last-EPS){absorbWater(t);if(last<limit&&previous!=0u&&brightest(throughput)>.001)boundarySurface(previous,previousModel,exitSide,t,false);finished=true;break;}
 }
 if(submerged&&brightest(throughput)>.001)absorbWater(limit);
 return finished;
}
// 星点固定在方向球的立体投影网格里；解析像素滤波保持点的能量，转动相机不会随机闪灭。
// 星心留在格内，邻域合成覆盖跨格的像素足迹；只绘制地平线以上的夜空。
vec3 stars(vec3 d){
 float night=1.0-smoothstep(-.18,.02,uSun.y);
 if(night<=0.0||d.y<=0.0)return vec3(0);
 vec2 p=d.xz/(1.0+d.y)*240.0,cell=floor(p);
 float footprint=uOrtho?.28:240.0*uSpan/uViewport.y/(1.0+d.y);
 float width=sqrt(.035*.035+.25*footprint*footprint);
 vec3 light=vec3(0);
 for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){
  ivec2 c=ivec2(cell)+ivec2(x,y);
  uint h=pcg(uint(c.x)*1973u+uint(c.y)*9277u);
  float chance=float(h&65535u)/65535.0;
  if(chance>.012)continue;
  vec2 center=vec2(c)+.2+.6*vec2(float(pcg(h)&65535u),float(pcg(h+1u)&65535u))/65535.0;
  vec2 delta=p-center;
  float intensity=.0015/(width*width)*exp(-.5*dot(delta,delta)/(width*width));
  light+=mix(vec3(.55,.7,1),vec3(1,.83,.6),float(pcg(h+2u)&255u)/255.0)*intensity*(.4+chance*120.0);
 }
 return light*night*smoothstep(0.0,.12,d.y);
}
// 背景天空；主射线与水面反射还能看到太阳与月亮的圆盘，漫反射反弹里的阳光已由直射项计入。
vec3 background(vec3 d){
 vec3 sky=skyRadiance(d)+stars(d);
 float toward=dot(d,uSun);
 sky+=uDirectLight*sunlight*30.0*smoothstep(.9996,.9997,toward)*smoothstep(-.05,.02,uSun.y);
 sky+=uDirectLight*vec3(.8,.85,1.0)*2.0*smoothstep(.9997,.9998,-toward)*smoothstep(-.02,.05,-uSun.y);
 return sky;
}
#if RENDER_TIER>=2
// 反射、折射与反弹依次送回同一个遍历入口。驱动内联函数时，每份片元程序只展开一份 march 和一份阴影遍历。
const int PRIMARY=0, BLOCK_REFLECT=1, SEA_REFLECT=2, SEA_TRANSMIT=3, SEA_EXIT=4, BOUNCE=5;
struct PathRay { vec3 start, direction, gain; float limit; bool submerged; int kind; };
float seaLimit(vec3 p,vec3 d){
 return uOcean&&abs(d.y)>1e-8?(uOceanHeight-p.y)/d.y:-1.0;
}
#if RENDER_TIER==3
float airSampleDistance(float localY,float dy,vec2 interval,float opacity){
 // 先按透射率抽光学距离，再反解均匀段和线性密度段的位置，权重仍为 1-T。
 // 二次方程用有理化的根，近水平的短光路也能稳定求解。
 float u=fract(pathSample.x+float(pcg(pixelSeed+19u)>>8u)/16777216.0);
 float optical=-log(max(1.0-u*opacity,1e-7))/uAirExtinction;
 // 雾顶密度为零，零距离样本直接取入口，避免二次方程出现 0/0。
 if(optical==0.0)return interval.x;
 float startY=localY+uWorldOrigin.y+dy*interval.x;
 float density=clamp(1.0-startY/AIR_TOP,0.0,1.0);
 if(dy==0.0)return interval.x+optical/density;
 if(startY<0.0){
  float below=dy>0.0?-startY/dy:1e30;
  if(optical<=below)return interval.x+optical;
  optical-=below;
  return interval.x+below+2.0*optical/(1.0+sqrt(max(0.0,1.0-2.0*dy*optical/AIR_TOP)));
 }
 if(dy<0.0){
  float above=startY/-dy,column=.5*(density+1.0)*above;
  if(optical>=column)return interval.x+above+(optical-column);
 }
 return interval.x+2.0*optical/(density+sqrt(max(0.0,density*density-2.0*dy*optical/AIR_TOP)));
}
#endif
// [Contract] 保持 RNG 消费顺序与单 march() 调用点稳定，确保累积采样收敛与编译体积不退化。
vec3 tracePath(vec3 view,vec3 origin){
 float distance=seaLimit(origin,view);
 PathRay job=PathRay(origin,view,vec3(1),distance>0.0?distance:1e30,uOcean&&origin.y<uOceanHeight,PRIMARY);
 vec3 color=vec3(0),seaPoint,seaView,seaGain,blockFront;
 float fog=0.0,seaDistance=0.0;
#if RENDER_TIER==3
 // 光影档的直射强度以地面受光为基准。累积档在雾顶还原入射日光后，
 // 表面和雾中采样点各自按真实路径衰减。参考高度固定在世界 Y=0，海面以上才计入雾层。
 float incidentSunGain=1.0;
 if(uAirExtinction>0.0&&uSun.y>0.0){
  vec2 airColumn=airInterval(-uWorldOrigin.y,uSun.y,1e30);
  // 雾顶入射日光最多提高三倍，避免浓雾或接近日落时反推出过强的光源。
  incidentSunGain=exp(min(log(3.0),airOpticalDepth(-uWorldOrigin.y,uSun.y,airColumn)));
 }
 float airTransmission=1.0;
 vec3 airRadiance=vec3(0);
 cameraInWater=job.submerged;
#endif
 bool sea=false,fromBelow=false,hasTransmission=false,block=false,bounce=false;
 vec3 transmitStart,transmitDir,transmitGain;
#if !R2_ONE_BOUNCE
 int bounces=0;
#endif
 // Each iteration consumes one ray. Only a diffuse/specular bounce can queue
 // another bounce, and the maximum depth matches the four-bounce GLSL path.
 for(;;){
  eye=job.start; ray=job.direction; primaryRay=job.kind==PRIMARY;
#if R2_ONE_BOUNCE
  captureBounce=primaryRay;
#else
  captureBounce=uPass==1&&(primaryRay||job.kind==BOUNCE);
#endif
  bool finished=march(job.limit,job.submerged);
#if R2_CUBE_PASS
  if(needsFullModel)return vec3(0);
#endif
  if(primaryRay&&!finished)return vec3(1e4,0,1e4);
  if(primaryRay){
   if(touched)viewDepth=firstDepth*dot(view,uForward);
   else if(distance>0.0&&brightest(throughput)>.001)viewDepth=distance*dot(view,uForward);
  }
  vec3 directFactor=vec3(1);
  bool shade=job.kind==PRIMARY||job.kind==BLOCK_REFLECT||uPass==1;
  vec3 shadowOrigin=shadePoint+shadeNormal*1e-3;
  vec3 shadowDirection=lightDir;
  bool surfaceShadow=shade&&shadeWeight>0.0;
  if(surfaceShadow&&uPass==1)shadowDirection=coneDirection(lightDir,.006);
#if RENDER_TIER==3
  vec2 air=vec2(0);
  if(primaryRay&&!cameraInWater&&uAirExtinction>0.0)
   air=airInterval(origin.y,view.y,touched?min(firstDepth,job.limit):job.limit);
  bool sampleAir=air.y>air.x;
  if(sampleAir)airTransmission=exp(-airOpticalDepth(origin.y,view.y,air));
  // 表面及雾中遮挡走同一个遍历调用点，避免驱动内联两份完整的世界查询。
  for(int query=surfaceShadow?0:1;query<(sampleAir&&brightest(lightColor)>0.0?2:1);query++){
   if(query==1){
    shadowOrigin=origin+view*airSampleDistance(origin.y,view.y,air,1.0-airTransmission);
    shadowDirection=lightDir;
   }
   vec3 transmittedLight=incidentSunGain*sunVisibility(shadowOrigin,shadowDirection);
#if R2_CUBE_PASS
   if(needsFullModel)return vec3(0);
#endif
   if(query==0)directFactor=transmittedLight;
   else{
    // Henyey–Greenstein 相函数偏向前方。直射着色使用 E/π，相函数的 1/(4π) 因而留下 1/4。
    const float g=.4;
    float phase=.25*(1.0-g*g)/pow(1.0+g*g-2.0*g*dot(view,lightDir),1.5);
    airRadiance=lightColor*transmittedLight*(phase*(1.0-airTransmission));
   }
  }
#else
  if(surfaceShadow)directFactor=sunVisibility(shadowOrigin,shadowDirection);
#if R2_CUBE_PASS
  if(needsFullModel)return vec3(0);
#endif
#endif
  vec3 lit=radiance+directSum*directFactor;
  if(job.kind==PRIMARY||job.kind==BOUNCE){
   sea=job.limit>0.0&&job.limit<1e30&&brightest(throughput)>.001;
   if(sea){
    seaPoint=job.start+job.direction*job.limit;seaView=job.direction;
    seaGain=job.gain*throughput;fromBelow=job.submerged;
    seaDistance=job.kind==PRIMARY?job.limit:length(job.start-uCamera)+job.limit;
   }
   color+=job.gain*lit;
   if(!sea){
    if(job.kind==PRIMARY){if(brightest(throughput)>.001)color+=throughput*background(view);}
    else color+=job.gain*throughput*skyRadiance(job.direction);
   }
   if(job.kind==PRIMARY){
    fog=touched&&!job.submerged?1.0-exp(-3.0*pow(firstDepth/uFog,8.0)):0.0;
    block=mirrored;blockFront=mirrorRadiance+mirrorDirect*directFactor;
   }
#if R2_ONE_BOUNCE
   bounce=job.kind==PRIMARY&&bounceWeight>0.0;
#else
   bounce=uPass==1&&bounceWeight>0.0&&bounces<min(4,uBounces)&&(primaryRay||!sea);
   if(bounce){bounceAlbedo*=job.gain;bounceSpecular*=job.gain;bounceAmbient*=job.gain;}
#endif
  }else{
   if(job.kind==BLOCK_REFLECT||job.kind==SEA_EXIT||(job.kind==SEA_REFLECT&&brightest(throughput)>.001))
    lit+=throughput*background(job.direction);
   color+=job.gain*lit;
  }
  // Finish the analytic interface before block-water reflection, then bounce.
  // Keep the random sequence stable across render tiers and backends.
  if(sea){
   sea=false;
   if(fromBelow){
    vec3 d=refract(seaView,vec3(0,-1,0),1.333);bool internal=dot(d,d)<.001;
    if(internal)d=reflect(seaView,vec3(0,1,0));
    job=PathRay(seaPoint+vec3(0,internal?-.001:.001,0),d,seaGain,internal?1e4:1e30,internal,SEA_EXIT);
    continue;
   }
   float rough;vec3 n=waveNormal((seaPoint+uWorldOrigin).xz,seaView,seaDistance,rough);
   vec3 micro=uPass==1?waterMicroNormal(n,seaView,rough):n;
   float f=fresnel(dot(-seaView,micro),.02);
   vec3 r=reflect(seaView,micro);if(uPass==0)r.y=abs(r.y);
   transmitStart=seaPoint-vec3(0,.001,0);transmitDir=refract(seaView,n,1.0/1.333);transmitGain=seaGain*(1.0-f);
   hasTransmission=true;
   if(r.y>0.0){
    job=PathRay(seaPoint+vec3(0,.001,0),r,seaGain*f*(uPass==1?waterMask(dot(n,r),rough):1.0),1e30,false,SEA_REFLECT);
    continue;
   }
  }
  if(hasTransmission){hasTransmission=false;job=PathRay(transmitStart,transmitDir,transmitGain,1e4,true,SEA_TRANSMIT);continue;}
  if(block){
   block=false;
   float rough;vec3 n=waveNormal((mirrorPoint+uWorldOrigin).xz,view,length(mirrorPoint-origin),rough);
   if(uPass==1)n=waterMicroNormal(n,view,rough);
   vec3 r=reflect(view,n);r.y=abs(r.y);float f=fresnel(dot(-view,n),.02);
   color=blockFront+(1.0-f)*(color-blockFront);
   job=PathRay(mirrorPoint+vec3(0,1e-3,0),r,f*mirrorWeight,1e30,false,BLOCK_REFLECT);
   continue;
  }
  if(bounce){
   bounce=false;
   color-=bounceAmbient;
#if R2_ONE_BOUNCE
   vec3 incoming=view;
#else
   bounces++;
   vec3 incoming=bounceView;
#endif
   float chance=brightest(bounceSpecular)/(brightest(bounceSpecular)+brightest(bounceAlbedo)+1e-6);
   vec3 d,gain;
   if(random()<chance){
    d=reflect(incoming,coneDirection(bounceShading,bounceRoughness));
    if(dot(d,bounceNormal)<=0.0)d=reflect(incoming,bounceNormal);
    gain=bounceSpecular/chance;
   }else{
    // 首次漫反射覆盖整个半球；后续反弹独立抽样，避免同一路径的方向互相锁定。
    vec2 uv;
#if R2_ONE_BOUNCE
    uv=pathSample.xy;
#else
    if(bounces==1)uv=pathSample.xy;
    else uv=vec2(random(),random());
#endif
    // 间接光也要跟着贴图法线转向；落入方块内部的方向没有入射光。
    d=cosineDirection(bounceShading,uv);
    if(dot(d,bounceNormal)<=0.0)break;
    gain=bounceAlbedo/(1.0-chance);
   }
   vec3 start=bouncePoint+bounceNormal*1e-3;
   float limit=seaLimit(start,d);
   job=PathRay(start,d,gain,limit>0.0?limit:1e30,uOcean&&start.y<uOceanHeight,BOUNCE);
   continue;
  }
  break;
 }
 // 视距边缘的淡出使用基础天空色，避免把太阳辉光直接叠到遮住天空的山体上。
 color=mix(color,baseSkyRadiance(view),fog);
#if RENDER_TIER==3
 color=color*airTransmission+airRadiance;
#endif
 return color;
}

#endif
// 一个像素的线性亮度。主射线之后最多再分出三类射线：阴影、水面反射、累积时的反弹。
// 反弹用看到的亮度替换代表表面的常量环境光，墙角、屋檐下因此自然变暗，亮面也会映到旁边；
// 有反射率的材质还会按菲涅耳的比例沿镜面方向反弹，光滑的表面因此映出周围。
// 多次反弹时，每一跳的表面再把自己的常量环境光换成下一跳看到的亮度。
vec3 tracePixel(vec2 pixel){
 vec2 screen=(pixel/uViewport-.5)*vec2(uViewport.x/uViewport.y,1)*uSpan;
 vec3 offset=screen.x*uRight+screen.y*uUp;
 vec3 direction=uOrtho?uForward:uForward+offset;
 rayLength=length(direction);ray=direction/rayLength;eye=uCamera+(uOrtho?offset:vec3(0));primaryRay=true;primaryTravel=0.0;
 viewDepth=-1.0;touched=false;firstDepth=-1.0;firstNormal=vec3(0);
 if(!uHasWorld&&!uOcean)return background(ray);
 vec3 view=ray,origin=eye;
#if R2_PICK
 march(1e30,false);return vec3(0);
#elif RENDER_TIER>=2
 return tracePath(view,origin);
#else
 bool underwater=uOcean&&!uPicking&&eye.y<uOceanHeight;
 float oceanDistance=uOcean&&!uPicking&&abs(ray.y)>1e-8?(uOceanHeight-eye.y)/ray.y:-1.0;
 bool oceanHit=oceanDistance>0.0;
 // 迭代用尽时输出极亮的品红，色调映射后仍是纯品红，实验脚本据此统计。
 if(!march(oceanHit?oceanDistance:1e30,underwater))return vec3(1e4,0,1e4);
 if(uPicking)return vec3(0);
 if(touched)viewDepth=firstDepth*dot(view,uForward);
 else if(oceanHit&&brightest(throughput)>.001)viewDepth=oceanDistance*dot(view,uForward);
 // 低档没有阴影、雾与水面效果。无限海面只是一层与静止水同色的透明平面，穿过后沿原方向继续；
 // 最终停在海平面以下的射线显示深水的颜色，而不是天空。
 vec4 waterColor=table(uFast,int(model(uWater).y)+3*4+3);
 vec3 waterLinear=linearColor(waterColor.rgb);
 vec3 color=radiance+directSum,remaining=throughput;
 bool deep=underwater;
 if(oceanHit&&brightest(remaining)>.001){
  radiance=vec3(0);directSum=vec3(0);throughput=vec3(1);
  eye=origin+view*oceanDistance;ray=view;primaryRay=false;
  contribute(waterLinear,waterColor.a,0.0,plainMaterial(vec3(0,underwater?-1:1,0)),false,1.0);
  vec3 surface=radiance+directSum,through=throughput;
  eye+=vec3(0,underwater?1e-3:-1e-3,0);
  march(1e30,false);
  color+=remaining*(surface+through*(radiance+directSum));
  remaining*=through*throughput;
  deep=!underwater;
 }
 if(brightest(remaining)>.001)
  color+=remaining*(deep?waterLinear*(ambient+lightColor*max(lightDir.y,0.0))*.5:background(view));
 return color;
#endif
}
// 每次绘制贡献一个样本。RGB 保存线性亮度，alpha 保存样本数。
#if R2_COMPUTE
void shadePixel(){
#else
void main(){
#endif
 // 相机射线以左下为原点，纹理读写使用左上原点的 pixelCoord。
 pixelSeed=pcg(uint(pixelCoord.x)*1973u+uint(uViewport.y-pixelCoord.y)*9277u);
 seed=pcg(pixelSeed+uFrame*26699u);
 setupLight();steps=0;faceTests=0;
 vec2 jitter=uJitter.xy;
 if(uPass==1){
  // 指定子格网格时，每个子格独立推进序列，避免网格周期与 Sobol 周期锁定。
  uint grid=uint(round(1.0/uJitter.z)),cells=grid*grid;
  pathSample=samplePath(uFrame/cells,cells==1u?pixelSeed:pcg(pixelSeed+uFrame%cells));
  jitter+=(pathSample.zw-.5)*uJitter.z;
 }
 #if R2_PICK
 pickedOwner=0;
#endif
 vec3 color=tracePixel(uPicking?uPickPixel:vec2(pixelCoord.x,uViewport.y-pixelCoord.y)+jitter);
 #if R2_PICK
 vec3 n=firstNormal/max(dot(abs(firstNormal),vec3(1)),1e-8);
 vec2 oct=n.z<0.0?(1.0-abs(n.yx))*mix(vec2(-1),vec2(1),greaterThanEqual(n.xy,vec2(0))):n.xy;
 outColor=vec4(touched?firstDepth:-1.0,oct,float(pickedOwner));return;
#endif
 if(uDebug==1)color=vec3(min(float(steps)/128.0,1.0),min(float(faceTests)/512.0,1.0),0);
 if(uDebug==2)color=vec3(float(faceTests>0),float(faceTests==0&&touched),0);
 // 对数色阶让近处方块和远景都容易分辨，1023 格以外沿用最远色。
 if(uDebug==3){
  float d=clamp(log2(1.0+max(viewDepth,0.0))/10.0,0.0,1.0);
  color=viewDepth<0.0?vec3(0):mix(mix(vec3(1,.85,.12),vec3(.05,.8,.65),min(2.0*d,1.0)),
                                    vec3(.2,.12,.75),max(2.0*d-1.0,0.0));
 }
#if !R2_PICK && !R2_COMPUTE
 if(frame.values[63].y>0.0)imageStore(outputDepth,ivec2(pixelCoord.xy),vec4(viewDepth));
#endif
 outColor=vec4(color,1.0);
 if(frame.values[63].x>0.0)outColor+=texelFetch(history,ivec2(pixelCoord.xy),0);
}

#if R2_COMPUTE
#include <dispatch>
#endif
