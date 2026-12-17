/**
 * 代发签约编辑框（组织端与农户端共用同一个组件、同一份记录）。
 *
 * 两个入口的区别只在于"哪个方向已经定了"：
 *  - 从代发组织页进来 → `orgPartyId` 定死，挑农户；
 *  - 从农户档案进来 → `farmerPartyId` 定死，挑组织。
 * 落库都是 `party_disbursement_contract` 一行（03 §9.38），两边读的是同一条关系。
 *
 * 三条硬规矩都在这儿摆给人看，命令层还会再判一遍（谁先拦下都一样）：
 *  - 每户同一时点至多一份有效协议：重叠直接拒绝，不静默覆盖；
 *  - 要换签必须显式勾选：旧协议保留并终止，「当初凭什么算给他代发」事后翻得回来；
 *  - 到期日含当日、留空即长期；生效日按粮站本地日期。
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { ALL, Choose } from "@/components/business/Choose";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CallOut } from "@/components/business/layout";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { bareControl } from "@/components/business/InlineField";
import { todayISO } from "@/lib/format";

export function ContractDialog({
  farmerPartyId,
  orgPartyId,
  onClose,
  onDone,
}: {
  /** 定死农户（从农户档案进来） */
  farmerPartyId?: number | null;
  /** 定死组织（从组织详情进来） */
  orgPartyId?: number | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const client = useQueryClient();
  const [farmer, setFarmer] = useState<number | null>(farmerPartyId ?? null);
  const [org, setOrg] = useState<number | null>(orgPartyId ?? null);
  const [kw, setKw] = useState("");
  const [orgKw, setOrgKw] = useState("");
  const [effective, setEffective] = useState(todayISO());
  const [expiry, setExpiry] = useState("");
  const [agreement, setAgreement] = useState("");
  const [remark, setRemark] = useState("");
  const [replace, setReplace] = useState(false);

  const farmerId = farmerPartyId ?? farmer;
  const { data: parties = [] } = useQuery({
    queryKey: ["parties-for-contract", kw],
    queryFn: () => api.listParties(kw, "all"),
    enabled: farmerPartyId == null,
  });
  const { data: orgs = [] } = useQuery({
    queryKey: ["disbursement-org-options", orgKw],
    queryFn: () => api.disbursementOrgOptions(),
    enabled: orgPartyId == null,
  });
  const { data: history = [] } = useQuery({
    queryKey: ["party-contracts", farmerId],
    queryFn: () => (farmerId ? api.partyContracts(farmerId) : Promise.resolve([])),
    enabled: farmerId != null,
  });
  const current = history.find((c) => c.state === "active" || c.state === "pending");
  const chosenOrg = orgs.find((o) => o.party_id === org);
  const targetOrgId = orgPartyId ?? org;

  const save = useMutation({
    mutationFn: () =>
      api.saveContract({
        farmer_party_id: farmerId!,
        org_party_id: targetOrgId!,
        effective_date: effective,
        expiry_date: expiry || null,
        agreement_no: agreement || null,
        remark: remark || null,
        replace,
      }),
    onSuccess: (c) => {
      toast.success(`已签约：${c.farmer_name} → ${c.org_name}`);
      void client.invalidateQueries({ queryKey: ["disbursement-org-contracts"] });
      void client.invalidateQueries({ queryKey: ["disbursement-orgs"] });
      void client.invalidateQueries({ queryKey: ["disbursement-org"] });
      void client.invalidateQueries({ queryKey: ["party-contracts", farmerId] });
      void client.invalidateQueries({ queryKey: ["party-effective-contract", farmerId] });
      void client.invalidateQueries({ queryKey: ["disbursement-org-pending"] });
      void client.invalidateQueries({ queryKey: ["contract-reconcile"] });
      void client.invalidateQueries({ queryKey: ["credits"] });
      void client.invalidateQueries({ queryKey: ["audits"] });
      onDone();
      onClose();
    },
    // 命令层回的是"在 X 至 Y 期间已由「甲」代发（要换签请勾选）"这种点名话术
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open onOpenChange={(v) => (v ? null : onClose())}>
      <DialogContent className="max-w-xl gap-4">
        <DialogHeader>
          <DialogTitle>{current ? "代发签约 / 换签" : "新增代发签约"}</DialogTitle>
          <DialogDescription>一家组织可签多户；每户同一时点最多一份有效协议。到期日含当日，留空为长期。</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {farmerPartyId == null && (
            <>
              <Label className="text-xs">
                查找农户
                <Input value={kw} onChange={(e) => setKw(e.target.value)} placeholder="按姓名或档案编号搜" className={bareControl} />
              </Label>
              <Label className="text-xs">
                农户
                <Choose
                  aria-label="农户"
                  className={bareControl}
                  value={farmer == null ? ALL : String(farmer)}
                  onChange={(v) => setFarmer(v === ALL ? null : Number(v))}
                  options={[{ value: ALL, label: "请选择" }, ...parties.map((p) => ({ value: String(p.id), label: `${p.name}（${p.code}）` }))]}
                />
              </Label>
            </>
          )}
          {orgPartyId == null && (
            <Label className="text-xs">
              代发组织
              <Choose
                aria-label="代发组织"
                className={bareControl}
                value={org == null ? ALL : String(org)}
                onChange={(v) => setOrg(v === ALL ? null : Number(v))}
                options={[
                  { value: ALL, label: "请选择" },
                  ...orgs
                    .filter((o) => !orgKw || o.name.toLowerCase().includes(orgKw.toLowerCase()))
                    .map((o) => ({ value: String(o.party_id), label: [o.name, o.township, o.village].filter(Boolean).join(" · ") })),
                ]}
              />
            </Label>
          )}
          {orgPartyId == null && orgKw ? <Input value={orgKw} onChange={(e) => setOrgKw(e.target.value)} placeholder="再按名称过滤一下" className={bareControl} /> : null}
          {current && farmerId != null ? (
            <CallOut tone="warning" title={`该户当前在册协议：${current.org_name}（${current.effective_date} ~ ${current.expiry_date ?? "长期"}）`}>
              {current.org_party_id === targetOrgId
                ? "与同一家组织重叠：勾选换签即按新日期续期，旧协议保留为历史。"
                : `勾选「换签」才会终止旧协议并新建；不勾选直接保存会被拒绝。`}
            </CallOut>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <Label className="text-xs">
              生效日
              <Input type="date" value={effective} onChange={(e) => setEffective(e.target.value)} className={bareControl} />
            </Label>
            <Label className="text-xs">
              到期日（留空＝长期）
              <Input type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} className={bareControl} />
            </Label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Label className="text-xs">
              协议编号
              <Input value={agreement} onChange={(e) => setAgreement(e.target.value)} placeholder="纸质合同的号，选填" className={bareControl} />
            </Label>
            <Label className="text-xs">
              备注
              <Input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="选填" className={bareControl} />
            </Label>
          </div>
          {chosenOrg && chosenOrg.account_tail == null ? (
            <p className="text-xs text-warning">该组织档案里还没有银行账号：可以签约，但银行转账登记付款前要先补账号。</p>
          ) : null}
          {current ? (
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
              换签（旧协议保留并终止，写明依据）
            </label>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={farmerId == null || targetOrgId == null || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? "保存中…" : current && replace ? "换签并保存" : "保存签约"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
